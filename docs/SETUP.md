# Setup: running the real delivery pipeline

GitHub Actions (`.github/workflows/ci.yml`) needs no setup. This guide wires up the **deployment** path: Azure
DevOps running `azure-pipelines.yml` against the AKS cluster from
[aks-gitops-platform](https://github.com/Urchman104u/aks-gitops-platform). Budget about an hour the first time,
and destroy the cluster afterwards (the platform's `docs/COST.md` has the numbers).

## 0. Release order (once)

The three repos depend on each other's tags, so publish them in this order:

1. **azure-pipelines-templates v1.1.0** (this repo's pipeline pins it, and CI checks against it).
2. **orders-api**, then tag **v1.0.0** (the platform's environments pull `deploy/base?ref=v1.0.0`).
3. **aks-gitops-platform v1.1.0** (its CI renders the orders-api environments, which needs step 2).

## 1. The cluster

Follow the platform's `docs/RUNBOOK.md` up to a healthy Argo CD (`terraform apply`, `bootstrap-argocd.sh`).
Argo CD then creates `orders-api-dev` and `orders-api-prod`. Their pods sit in `ImagePullBackOff` until the
first pipeline run, because the manifests still hold the `:bootstrap` placeholder tag. That is expected.

## 2. Azure DevOps project

1. Create a free organisation at <https://dev.azure.com> and a project, for example `portfolio`.
2. **GitHub service connection** (Project settings → Service connections → GitHub), named `github-urchman104u`.
   It must be able to **push** to `aks-gitops-platform`: the Promote stage commits there. Tick
   "Grant access permission to all pipelines" or approve it on the first run.
3. **Azure Resource Manager service connection**, named `azure-aks-lab`: *Workload identity federation
   (automatic)*, scope **resource group `rg-aksplat-dev`**. No secret is created.
4. Open the connection → *Manage service principal* and note the **Object ID** of the enterprise application.
   The automatic setup also gives it Contributor on the resource group; the grants in step 3 are all it needs,
   so remove that Contributor assignment afterwards for least privilege.

## 3. Grant the pipeline its rights (platform repo)

```bash
cd aks-gitops-platform
./scripts/onboard-app.sh orders-api        # sets your ACR in gitops/apps/orders-api and prints the next steps
git add gitops/apps/orders-api && git commit -m "chore(orders-api): use registry <acr>" && git push
```

Add the pipeline identity to `terraform/environments/dev/terraform.tfvars` and apply:

```hcl
delivery_pipelines = {
  orders-api = {
    principal_id = "<object id from step 2.4>"
    namespaces   = ["orders-api-dev", "orders-api-prod"]
  }
}
```

That grants exactly: **AcrPush** on the registry, **AKS Cluster User** (fetch a kubeconfig) and **AKS RBAC
Writer** on those two namespaces. The pipeline cannot read or change anything else in the cluster.

## 4. A self-hosted agent inside the API allow-list

The cluster's API server only accepts your IP, so Microsoft-hosted agents cannot reach it. Run the agent on
your own machine (WSL Ubuntu works):

1. Organisation settings → Agent pools → *Add pool* → Self-hosted, named **`lab-agents`**.
2. *New agent* → Linux, and follow the download / `./config.sh` / `./run.sh` steps it shows (a PAT with
   *Agent Pools: Read & manage* scope).
3. The agent needs: `az`, `kubectl`, `kubelogin`, `docker` (the agent user in the `docker` group), `git`,
   `curl` and `python3`. The template downloads Trivy itself.

## 5. Environments and the production gate

Pipelines → Environments: create **`orders-api-sandbox`** and **`orders-api-prod`**. On `orders-api-prod` add
*Approvals and checks → Approvals* with yourself as approver. The Promote stage for `main` now pauses until
someone approves, and the environment keeps a deployment history.

## 6. Point the pipeline at your registry and run it

1. In this repo's `azure-pipelines.yml`, set `containerRegistry` to the value `onboard-app.sh` printed
   (the ACR name, without `.azurecr.io`). CI's contract check warns while the placeholder is still there.
2. Pipelines → New pipeline → GitHub → `orders-api` → *Existing Azure Pipelines YAML file* →
   `/azure-pipelines.yml`.
3. Create a `dev` branch and push to it:
   ```bash
   git checkout -b dev && git push -u origin dev
   ```
4. Watch the stages: Build → PrepareCluster → Promote (a `[skip ci]` commit appears in
   `aks-gitops-platform`) → VerifyRollout ("Argo CD has applied sha256:…", then "Rollout complete").
5. Call it through the gateway (the platform runbook shows how to find the gateway IP):
   ```bash
   curl -sk --resolve orders-api-dev.lab.internal:443:<gateway-ip> \
     https://orders-api-dev.lab.internal/api/orders
   ```
6. Merge `dev` into `main` to run the same path into `orders-api-prod`, approving when asked.

## 7. Optional: sign images

1. In the platform Key Vault create an RSA key named `cosign-lab`, and give the pipeline identity *Key Vault
   Crypto User* on it.
2. Set `signImages: true`, and in both destinations `keyVaultName` and `cosignKeyName`. The contract check
   refuses `signImages: true` without them.
3. Export the public key and enable the platform's optional `verify-image-signatures` policy (Audit first).

## Screenshots worth taking

1. Azure Pipelines run with all stages green (and the approval on prod).
2. VerifyRollout log: "Argo CD has applied sha256:…".
3. The Promote commit in `aks-gitops-platform` (a one-line digest diff).
4. Argo CD: `orders-api-dev` Synced / Healthy, with the resource tree.
5. `curl` through the gateway returning an order, plus the `x-request-id` header.
6. A rollback: `git revert` of the Promote commit and Argo CD rolling back to the previous digest.
7. GitHub Actions: all four jobs green; the SBOM artifact.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Promote: "has no 'image: …' line to update" | `containerRegistry` differs from the registry in the GitOps manifest. Rerun `onboard-app.sh` and match the two. |
| PrepareCluster: "Namespace … does not exist" | Argo CD has not synced the app yet, or the AppProject lacks the namespace. Check the `apps-sandbox` ApplicationSet. |
| PrepareCluster: "cannot 'create configmaps'" | `delivery_pipelines` not applied, or the wrong object ID (use the enterprise application's, not the app registration's). |
| `az aks get-credentials` / kubectl times out | The agent is not inside `api_server_authorized_ip_ranges` (your IP changed?). |
| VerifyRollout times out with the new digest visible | Pods fail to start: `kubectl describe pod -n orders-api-dev`. Kyverno denials show as events on the ReplicaSet. |
| Pull access denied from the nodes | The kubelet identity's AcrPull is missing; reapply Terraform. |
