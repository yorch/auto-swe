-- AlterTable
ALTER TABLE "worker_egress_capabilities" ADD COLUMN     "github_api_host" TEXT,
ADD COLUMN     "github_env_app" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "github_env_app_installation" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "github_env_token" BOOLEAN NOT NULL DEFAULT false;
