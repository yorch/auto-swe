import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prisma } from '@auto-swe/shared/db';
import { assertArtifactStorageReady } from '@auto-swe/shared/lib/artifactStore';
import { assertEncryptionKeyConfigured } from '@auto-swe/shared/lib/crypto';
import { assertWorkspaceInfraEnv, resolveWorkspaceInfra } from '@auto-swe/shared/lib/systemConfig';
import { assertBuiltinStepsRegistered } from '@auto-swe/shared/workflow';
import { DefaultLogger, NativeConnection, Runtime, Worker } from '@temporalio/worker';
import { sweepStaleSetupArchives } from './activities/agentRunSetupArchive.js';
import * as activities from './activities/index.js';
import { otel } from './instrument.js';
import { activityNodeTagInterceptor } from './lib/activityNodeTag.js';
import { activitySpanInterceptor } from './lib/activitySpans.js';
import { assertConfigReady } from './lib/config/assertReady.js';
import { ignoredPriceOverrideVars } from './lib/costTracking.js';
import { assertGlobalEgressReady } from './lib/egressBoot.js';
import {
  probeEgressCapability,
  probeGitHubEnvCredential,
  startEgressReporting,
} from './lib/egressCapability.js';
import { activityHttpCaptureInterceptor, installHttpCapture } from './lib/httpCapture.js';
import { startLivenessFile } from './lib/livenessFile.js';
import { initMetrics } from './lib/metrics.js';
import { OtelForwardingLogger } from './lib/otelLogger.js';
import { initTemporalClient } from './lib/temporalClient.js';
import { activityTranscriptInterceptor } from './lib/transcriptRecorder.js';
import { createWorkflowSpanSinks } from './lib/workflowSpanSink.js';
import {
  assertDockerDaemonReachable,
  assertDockerDiskLimit,
} from './lib/workspaceBackend/docker.js';
import { assertDockerBroker } from './lib/workspaceBackend/dockerBroker.js';
import { assertDockerRuntime } from './lib/workspaceBackend/dockerRuntime.js';
import { workspaceBackend } from './lib/workspaceBackend/index.js';
import { assertKubernetesReady } from './lib/workspaceBackend/kubernetes/ready.js';
import { warnIfWorkspaceDnsUnreachable } from './lib/workspaceDns.js';

async function run() {
  installHttpCapture();
  // Every provider credential and integration secret decrypts through this
  // key; without it the first LLM call fails inside an activity instead of
  // the process refusing to start. Check before anything else is initialised.
  assertEncryptionKeyConfigured();
  // After the instrument.ts preload, so the instruments bind to the real provider.
  initMetrics();

  // Install Temporal runtime with OTel metrics if endpoint is available, and a
  // logger that also exports every SDK and activity log line over OTLP.
  const otelEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (otelEndpoint) {
    Runtime.install({
      logger: new OtelForwardingLogger(new DefaultLogger('INFO')),
      telemetryOptions: {
        metrics: {
          otel: { headers: {}, url: otelEndpoint },
        },
      },
    });
  }

  // Refuse to start if the DB doesn't have every required config row. The
  // dashboard at /models is the bootstrap path — bring up the
  // gateway + web first, sign in as admin, add the rows, then start the
  // worker. If this throws the process exits non-zero so an orchestrator
  // (Docker Compose restart policy, K8s, etc.) keeps the worker out of the
  // rotation until config is complete.
  await assertConfigReady();

  // The worker writes artifacts and the database's rows name the store they were
  // written to. Refuse to boot against a mounted directory that is not that store
  // (a wrong bind mount, or a volume that failed to attach) — reading would fail
  // on every request, and the retention sweep would delete rows whose files are on
  // the real volume.
  await assertArtifactStorageReady('worker');

  // The resolvers fall back to defaults on a bad value (they run on paths that
  // must not throw), so a typo in the deploy environment would otherwise run
  // with different limits than the operator wrote. Fail the boot instead.
  assertWorkspaceInfraEnv();
  await assertGlobalEgressReady();
  // Advisory, and deliberately so: this names the DNS cause behind a failure the
  // egress-capability probe below would only report generically. It must never
  // refuse the boot.
  await warnIfWorkspaceDnsUnreachable();
  // A worker that cannot reach the daemon still starts and takes work, then
  // fails inside the first activity; refuse the boot instead.
  await assertDockerDaemonReachable();
  await assertDockerBroker();
  await assertDockerDiskLimit();
  await assertDockerRuntime();

  // A Kubernetes worker proves its cluster can hold the line before it takes
  // work: the RBAC it needs, and that NetworkPolicy is actually enforced (the
  // metadata block and egress control live there, not in the pod spec).
  if (resolveWorkspaceInfra().backend === 'kubernetes') {
    await assertKubernetesReady(workspaceBackend());
  }

  // MODEL_PRICE_* once overrode a model's price; the model catalog replaced it.
  // Name any still set, so a deployment that relied on one learns it is no
  // longer read instead of silently pricing at the catalog's rate.
  const ignoredPriceOverrides = ignoredPriceOverrideVars();
  if (ignoredPriceOverrides.length > 0) {
    console.warn(
      `Ignoring ${ignoredPriceOverrides.join(', ')}: per-model price overrides are no longer read. ` +
        'Set the price in the model catalog instead: PUT /api/v1/platform/model-catalog/<id> for a ' +
        'listed model, POST /api/v1/platform/model-catalog for one it lacks.'
    );
  }

  // Every step the worker promises in BUILTIN_STEPS must have registry
  // metadata, or validateSpec flags a shipped template as UNKNOWN_STEP and the
  // editor cannot render it. Cheap, synchronous, and better failed here than
  // discovered on the first template save.
  assertBuiltinStepsRegistered();

  // An agent run's adversary keeps its setup archive in the temp directory until its activity
  // ends; one a killed worker left behind would otherwise stay until the disk filled.
  const staleArchives = await sweepStaleSetupArchives();
  if (staleArchives > 0) {
    console.warn(
      `Removed ${staleArchives} stale adversary setup archive(s) from the temp directory.`
    );
  }

  // Temporal reads the concurrency cap when the worker is created, so it is an
  // environment variable (`WORKER_MAX_CONCURRENT_ACTIVITIES`): changing it means
  // a restart either way.
  const { maxConcurrentActivities } = resolveWorkspaceInfra();
  const connection = await NativeConnection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? 'localhost:7233',
  });
  await initTemporalClient();

  // Resolve workflow path relative to this file (ESM-compatible). Prefer
  // the TypeScript source so tsx-watch dev runs work; fall back to the
  // compiled .js for production (`node dist/index.js`).
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const workflowsTs = path.resolve(__dirname, './workflows/index.ts');
  const workflowsJs = path.resolve(__dirname, './workflows/index.js');
  const workflowsPath = existsSync(workflowsTs) ? workflowsTs : workflowsJs;
  // Same dev/prod split for the workflow interceptor that stamps each dispatched
  // activity with its spec node (see workflows/nodeTagInterceptor.ts).
  const nodeTagTs = path.resolve(__dirname, './workflows/nodeTagInterceptor.ts');
  const nodeTagJs = path.resolve(__dirname, './workflows/nodeTagInterceptor.js');
  const nodeTagInterceptorPath = existsSync(nodeTagTs) ? nodeTagTs : nodeTagJs;
  // ...and for the one that forwards the starter's trace context to every
  // scheduled activity (see workflows/traceContextInterceptor.ts).
  const traceTs = path.resolve(__dirname, './workflows/traceContextInterceptor.ts');
  const traceJs = path.resolve(__dirname, './workflows/traceContextInterceptor.js');
  const traceContextInterceptorPath = existsSync(traceTs) ? traceTs : traceJs;

  const worker = await Worker.create({
    activities,
    connection,
    // One span + duration sample per activity attempt, parented on the trace
    // the workflow's starter was in; see lib/activitySpans.ts.
    // The node-tag pair attributes AgentTrace rows to the spec node that ran them.
    interceptors: {
      // The transcript recorder is last: it must run inside the node-tag ALS
      // and the activity span to attribute its rows (see lib/transcriptRecorder.ts).
      activity: [
        activitySpanInterceptor,
        activityNodeTagInterceptor,
        activityTranscriptInterceptor,
        activityHttpCaptureInterceptor,
      ],
      workflowModules: [nodeTagInterceptorPath, traceContextInterceptorPath],
    },
    // Most activities hold a Docker workspace (clone + container) — an
    // explicit cap keeps a burst of workflows from exhausting the Docker
    // host. The Temporal default (100) is far past what one host can serve.
    maxConcurrentActivityTaskExecutions: maxConcurrentActivities,
    namespace: 'default',
    // Exports each run's workflow span, whose ids the trace-context workflow
    // interceptor derives; see lib/workflowSpanSink.ts.
    sinks: createWorkflowSpanSinks(otel.workflowSpans),
    taskQueue: 'engineering-workflow',
    // Temporal bundles workflows separately (V8 isolate).
    // Only type-only imports are allowed in workflow files.
    workflowsPath,
  });

  console.log('Worker started, polling task queue: engineering-workflow');
  const capability = await probeEgressCapability();
  const stopEgressReporting = await startEgressReporting(
    prisma,
    capability,
    'engineering-workflow',
    // Whether this worker's environment supplies the instance's GitHub credential, so launch
    // preflight does not refuse a run only the worker's environment can authenticate.
    await probeGitHubEnvCredential()
  );
  // The image's HEALTHCHECK reads this file's mtime; it is refreshed only while
  // the worker is RUNNING, so a stopped or wedged worker goes unhealthy.
  const stopLiveness = startLivenessFile({ isRunning: () => worker.getState() === 'RUNNING' });
  try {
    await worker.run();
  } finally {
    stopLiveness();
    await stopEgressReporting();
  }
  // A graceful stop flushes the batched spans, workflow spans included.
  await otel.shutdown();
}

run().catch(async (err) => {
  console.error('Worker failed to start:', err);
  await otel.shutdown();
  process.exit(1);
});
