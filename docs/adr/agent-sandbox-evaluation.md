# agent-sandbox as a workspace backend — evaluation

[kubernetes-sigs/agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox) is a Kubernetes
controller with a `Sandbox` custom resource for isolated, stateful, singleton workloads. This records
how it differs from the Kubernetes workspace backend ([`architecture.md`](../architecture.md#kubernetes-backend)),
what a driver for it would have to do, and what is deliberately not decided. Nothing in the repository
names agent-sandbox, and no driver exists. Statements about agent-sandbox come from its published
documentation and were not exercised against a cluster; the unverified ones are listed in D4.

## D1 — The two models differ in who owns the pod

**Status**: Proposed
**Decision**: Treat agent-sandbox as a lifecycle layer over a pod, not as a different isolation
mechanism.

| | Kubernetes backend | agent-sandbox |
|---|---|---|
| Pod lifecycle owner | The worker (`kubernetes/driver.ts`) | An in-cluster controller |
| Unit of creation | Pod plus a per-pod `Secret` | `Sandbox` (or a `SandboxClaim`), which the controller turns into a Pod and a Service, plus optional PVCs |
| Expiry | `activeDeadlineSeconds`, enforced by the kubelet, plus the orphan sweep | `shutdownTime`, enforced by the controller |
| Identity | None: a lost pod is a lost workspace | A `Sandbox` keeps its name and Service; a replacement pod appears behind them |
| Start-up | Cold create on every run | Cold create, or adoption of a pre-started pod from a `SandboxWarmPool` |
| Reaching the pod | `kubectl exec` and tar | Client SDKs (Python, Go, TypeScript): run commands, read and write files. Streaming and signals need the `sandboxd` runtime |
| Isolation | `RuntimeClass` (gVisor, Kata) through `K8S_WORKSPACE_RUNTIME_CLASS` | The same field in `spec.podTemplate` |

**Reason**: The isolation story is not what differs. Both reach gVisor or Kata through a pod's
`runtimeClassName`, and the NetworkPolicy model is the same.

## D2 — Warm pools do not fit per-run workspaces

**Status**: Proposed
**Decision**: Do not plan around `SandboxWarmPool`.

A pool holds identical pods started from one `SandboxTemplate`. A claim adopts one; it is not
recycled afterwards. Per-claim `env` and `volumeClaimTemplates` force a cold start from the pool's
template instead of adopting a warm pod, and the documentation shows no claim-level override of the
image or resources. The workspace spec carries exactly those per-run inputs:

| Per-run input | Effect on a pool |
|---|---|
| Image (`executorImageFor(repo)`: default, Python, JVM, Go, a repository's own) | One template and pool per image |
| CPU and memory (`workspace.memory`, `workspace.cpus`, per team, organization or template) | One pool per image and size pair |
| `secretEnv` (the registry-proxy token) | Env on a claim forces a cold start, so it would need another channel, such as the stdin preamble after the claim |
| Service sidecars | Part of the pod spec, so a run with services cannot use a generic pool |

The combinations multiply. A warm path could cover only default configurations, each holding idle
pods; everything else cold-starts, as it does today.

**Alternatives considered**: One pool per standard stack with a direct `Sandbox` for the rest, which
is the realistic shape if start-up latency is measured to matter. One generic image with tools
installed after the claim, which gives up per-stack images and pays setup on every run.

## D3 — Without warm pools, most capabilities carry over; the gain is small

**Status**: Proposed
**Decision**: A driver, if built, creates a `Sandbox` per run from a `podTemplate` built by the same
code as `buildWorkspacePod`, and keeps `kubectl exec` against the backing pod for exec, spawn, copy
and pause.

`spec.podTemplate` is a full pod template, so the image, size, `restricted` PodSecurity settings,
sidecars, `RuntimeClass`, `hostAliases` and `secretKeyRef` env are expressible. `kubectl exec` on a
normal pod keeps `spawn()` returning a real `ChildProcess`, the secret-env stdin preamble and the
validated tar copy. The SDK transport would not: it has no `ChildProcess`, and copy and secret
delivery would have to be rewritten.

What it adds over the current backend is an expiring declarative object, optional persistence and a
CRD other tooling understands. It costs a controller and CRDs as a cluster dependency, new RBAC,
a changed reap (list Sandboxes, not pods) and boot gates for the new resources. The Docker-only
features (shell steps, container steps, volumes) would stay unsupported, as on the current Kubernetes
backend.

**Reason**: A reason to build it is persistent or resumable workspaces, or alignment with an
agent-sandbox ecosystem. Isolation is already covered.

## D4 — What to verify before building

**Status**: Proposed
**Decision**: A spike answers these first, in this order.

1. **Replacement of a dead pod.** The controller is expected to recreate a pod behind a stable
   `Sandbox`. The backend's model is that a lost pod is a lost workspace and fails visibly. A silent
   replacement gives a fresh `emptyDir`, a new keeper PID and none of the agent's changes while the
   run continues. If it happens, the driver has to detect it (a changed pod UID) and fail the run.
2. **Two timers.** Whether a pod that exceeds `activeDeadlineSeconds` is recreated, and how that
   interacts with `shutdownTime`.
3. **Secret ownership.** The per-pod `Secret` is owner-referenced to the Pod so deleting the pod
   collects it. Whether the controller passes `secretKeyRef` env through unchanged, and which object
   should own the `Secret`.
4. **Pod fields and labels.** That every field `buildWorkspacePod` sets (`shareProcessNamespace`,
   `hostAliases`, security context) survives the controller, and which labels reach the pod for the
   NetworkPolicy and the orphan sweep.
5. **API stability.** The API groups are `v1beta1` in the documentation.
6. **Claim without a pool.** Whether a `SandboxClaim` can name a template with no warm pool.

## Limitations

- This is a desk evaluation. No agent-sandbox cluster was run and no code was written.
- The `kubectl exec` path is inferred from the backing pod being an ordinary pod; the project's own
  documentation describes the SDK transport.
