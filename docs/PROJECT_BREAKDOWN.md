# Project breakdown and interview guide: orders-api

## 30-second pitch

"I built the end-to-end path for a service: an Orders API in Node.js with no runtime dependencies, delivered by
my own Azure Pipelines templates onto my AKS GitOps platform. The pipeline builds the image with the tests
inside it, scans it, pushes it, writes the image digest into the GitOps repo and then waits until Argo CD has
actually rolled that digest out. The pipeline's identity can only touch its own two namespaces, and rollback is
a git revert. CI also checks that the pipeline file still matches the template's parameters at the pinned tag,
which is the most common way shared templates and their consumers drift apart."

## 2-minute walkthrough (follow the diagram)

1. **Code.** A small API, but with the things that hurt in production done properly: idempotent creates,
   ETag/If-Match concurrency, a status state machine, problem-details errors, metrics by route pattern.
2. **Image.** Multi-stage Dockerfile: lint, 79 tests with a coverage gate and an OpenAPI drift check run in the
   first stage; the runtime is distroless Node.js 26 as UID 65532. A failing test means no image, from any
   pipeline.
3. **Pipeline.** `azure-pipelines.yml` is about 100 lines of parameters; the logic is the shared template
   pinned to v1.1.0. `dev` deploys to `orders-api-dev`, `main` to `orders-api-prod` after an approval.
4. **GitOps.** Promote commits only `image: …@sha256:…`. The platform repo's environment folder pulls my
   `deploy/base` at a release tag. Argo CD syncs; Kyverno checks the pod at admission.
5. **Verification.** VerifyRollout waits until the Deployment shows that exact digest, then `rollout status`.
   Green means "running in the cluster", not "commit pushed".
6. **Security.** Pipeline identity via workload identity federation (no secret), AcrPush plus AKS RBAC Writer
   on two namespaces only, granted by Terraform with tests. The agent is self-hosted because the API server
   only accepts allow-listed IPs.

## Likely questions and answers

**Why Node.js with no dependencies? Isn't that reinventing wheels?**
Deliberately, for this service: no transitive CVEs, an image with nothing in it but the runtime and my code,
and a supply chain I can fully explain. The cost is about 300 lines I own (router, metrics, logger), all tested.
For a bigger service I'd use Fastify and prom-client; ADR 0001 says where the line is.

**Why run tests inside `docker build` when CI already runs them?**
Because the template that produces the deployable image is a different system from GitHub Actions. Putting the
gate in the Dockerfile means the guarantee travels with the image definition. The runtime stage copies a marker
from the test stage so BuildKit cannot skip it.

**How does graceful shutdown work, and why does it matter?**
On SIGTERM the readiness probe returns 503 immediately, but the server keeps serving for 5 seconds while the
endpoint is removed from the Service and Envoy. Then it stops accepting, finishes in-flight requests and closes
idle keep-alive connections, with a 20-second hard stop, inside a 30-second grace period. Without the drain
window you get a burst of 502s on every rollout. CI proves it: `docker stop` must log "shutdown complete" and
exit 0.

**Why promote by digest and not by tag?**
Tags are mutable; a digest is exactly the bytes that were scanned (and signed, when enabled). The rollout check
compares the digest, so it can't be fooled by a cached `:latest`.

**What can the pipeline do in the cluster?**
Push to ACR, fetch a kubeconfig, and act as AKS RBAC Writer in `orders-api-dev` and `orders-api-prod`: it writes
its ConfigMap and watches its rollout. It never applies Deployments, and it cannot see other namespaces. That's
`delivery_pipelines` in the platform's Terraform, with `terraform test` runs that assert the role names and
reject platform namespaces.

**What's the pipeline contract check?**
Azure DevOps only reports a wrong template parameter when someone queues a run. My check loads the template at
the pinned tag from GitHub and fails CI if a parameter is unknown, has the wrong type, isn't an allowed value, a
required one is missing, the sandbox/prod objects have the wrong keys, or the names the template uses at deploy
time (Deployment, first container, Service port, OpenAPI path) don't exist in my manifests.

**Tell me about a bug you found.**
Onboarding this service exposed a silent failure in my own template: if the GitOps manifest pointed at a
different registry, `sed` matched nothing, the stage logged "already up to date" and exited 0, and the rollout
check timed out five minutes later with a misleading message. I fixed it in templates v1.1.0 by verifying the
new reference is in the file after the edit, and this service pins v1.1.0. The platform's validator now also
rejects an environment whose image line the pipeline couldn't rewrite.

**Why idempotency keys and ETags on a demo API?**
Because retries and concurrent edits are normal, especially during rollouts, and these features are hard to
add after clients exist. Same key + same body returns the original order; same key + different body is a 422;
a stale If-Match is a 412.

**How would you scale this for real?**
A database behind the same store interface (PostgreSQL via workload identity, migrations as a pre-sync hook),
OpenTelemetry traces, SLO alerts on the existing metrics, canary releases with Argo Rollouts, and signing turned
on with the platform's signature policy in Deny mode.

## Demo script (5 minutes)

1. Show the diagram, then `azure-pipelines.yml`: "everything else is the template".
2. Show a green pipeline run and open VerifyRollout: "Argo CD has applied sha256:…".
3. Open the Promote commit in the platform repo: a one-line digest change.
4. Argo CD: `orders-api-dev` Synced/Healthy. `curl` an order through the gateway; show `x-request-id`.
5. `git revert` that commit; watch Argo CD roll back without a rebuild.
6. GitHub Actions: the four jobs, the SBOM artifact, and the contract check output (branch → namespace map).

## Being honest about scope

- The store is in memory: restarts lose data, and each replica has its own orders. That's stated in the code
  and the README, and the store interface is the seam for a database.
- Dev and prod share one lab cluster (separate namespaces) to keep cost near zero.
- The GitHub Actions workflow and the offline tests are verified; the Azure Pipelines run needs the cluster,
  an Azure DevOps project and a self-hosted agent (docs/SETUP.md).
