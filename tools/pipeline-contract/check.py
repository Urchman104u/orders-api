#!/usr/bin/env python3
"""Checks azure-pipelines.yml against the template it extends, without Azure DevOps.

Azure DevOps only reports a bad parameter when someone queues a run. This
check fails the GitHub CI instead, on the commit that broke it:

  * the pipeline extends templates/ci-cloud-workflow.yml from a repository
    resource pinned to a release tag (refs/tags/vX.Y.Z)
  * every parameter passed exists in the template at that tag, has the right
    type, and is one of the allowed values where the template lists them
  * every parameter the template requires is passed
  * the sandbox/prod objects carry exactly the keys the template reads
  * the names the template uses at deploy time match deploy/base (Deployment,
    first container, Service and its port) and the OpenAPI route the app serves
  * namespaces follow the platform convention <service>-<branch> / <service>-prod

The template is fetched from GitHub at the pinned tag, or read from --template.

Usage: python tools/pipeline-contract/check.py [--repo-root .] [--template FILE]
Exit code 1 on any error. Warnings (placeholders left in) do not fail.
"""

from __future__ import annotations

import argparse
import os
import re
import sys
import urllib.request

import yaml

TEMPLATE_PATH = "templates/ci-cloud-workflow.yml"
TAG_REF = re.compile(r"^refs/tags/v\d+\.\d+\.\d+$")
ACR_NAME = re.compile(r"^[a-z0-9]{5,50}$")
PYTHON_TYPES = {
    "string": (str,),
    "boolean": (bool,),
    "number": (int, float),
    "object": (dict, list),
}


class Result:
    def __init__(self) -> None:
        self.errors: list[str] = []
        self.warnings: list[str] = []
        self.mapping: list[tuple[str, str, str, str]] = []

    def error(self, message: str) -> None:
        self.errors.append(message)

    def warn(self, message: str) -> None:
        self.warnings.append(message)


def load_yaml(path: str):
    with open(path, encoding="utf-8") as handle:
        return yaml.safe_load(handle)


def fetch_template(repo: str, ref: str) -> str:
    tag = ref.removeprefix("refs/tags/")
    url = f"https://raw.githubusercontent.com/{repo}/{tag}/{TEMPLATE_PATH}"
    with urllib.request.urlopen(url, timeout=30) as response:  # noqa: S310 - fixed https host
        return response.read().decode("utf-8")


def template_parameters(template: dict) -> dict[str, dict]:
    return {p["name"]: p for p in template.get("parameters", []) if isinstance(p, dict) and "name" in p}


def documents(path: str) -> list[dict]:
    with open(path, encoding="utf-8") as handle:
        return [d for d in yaml.safe_load_all(handle) if isinstance(d, dict)]


def check(pipeline: dict, template: dict, repo_root: str) -> Result:
    result = Result()

    # ---- extends + resources -------------------------------------------------
    extends = pipeline.get("extends") or {}
    if extends.get("template") != f"{TEMPLATE_PATH}@templates":
        result.error(f"extends.template must be {TEMPLATE_PATH}@templates, got {extends.get('template')!r}")
    repos = {r.get("repository"): r for r in (pipeline.get("resources") or {}).get("repositories", [])}
    templates_repo = repos.get("templates")
    if not templates_repo:
        result.error("resources.repositories has no 'templates' entry")
    elif not TAG_REF.match(str(templates_repo.get("ref", ""))):
        result.error(f"the templates repository must be pinned to a release tag, got {templates_repo.get('ref')!r}")

    params = extends.get("parameters") or {}
    declared = template_parameters(template)

    # ---- parameter contract ----------------------------------------------------
    for name, value in params.items():
        spec = declared.get(name)
        if spec is None:
            result.error(f"parameter {name!r} is not declared by the template")
            continue
        expected = PYTHON_TYPES.get(spec.get("type", "string"))
        if expected and not isinstance(value, expected):
            result.error(f"parameter {name!r} must be a {spec.get('type')}, got {type(value).__name__}")
        if "values" in spec and value not in spec["values"]:
            result.error(f"parameter {name!r} must be one of {spec['values']}, got {value!r}")
    for name, spec in declared.items():
        if "default" not in spec and name not in params:
            result.error(f"required parameter {name!r} is missing")

    for destination in ("sandbox", "prod"):
        default_keys = set((declared.get(destination) or {}).get("default") or {})
        given = params.get(destination)
        if given is None:
            continue
        if not isinstance(given, dict):
            result.error(f"{destination} must be an object")
            continue
        missing, extra = default_keys - set(given), set(given) - default_keys
        if missing:
            result.error(f"{destination} is missing keys the template reads: {sorted(missing)}")
        if extra:
            result.error(f"{destination} has keys the template ignores: {sorted(extra)}")

    alias = params.get("gitOpsRepoAlias", (declared.get("gitOpsRepoAlias") or {}).get("default"))
    if alias not in repos:
        result.error(f"gitOpsRepoAlias {alias!r} has no matching resources.repositories entry")
    elif not str(repos[alias].get("ref", "refs/heads/")).startswith("refs/heads/"):
        result.error(f"the GitOps repository {alias!r} must track a branch (Promote pushes to it)")

    # ---- names the template uses at deploy time --------------------------------
    service = params.get("serviceName", "")
    registry = str(params.get("containerRegistry", ""))
    if not ACR_NAME.match(registry):
        result.error(f"containerRegistry {registry!r} must be an ACR name: 5-50 lowercase letters or digits")
    elif "changeme" in registry:
        result.warn("containerRegistry is still the placeholder; set it to your ACR name before the first run")

    base = os.path.join(repo_root, "deploy", "base")
    deployment = next((d for d in documents(os.path.join(base, "deployment.yaml")) if d.get("kind") == "Deployment"), {})
    services = [d for d in documents(os.path.join(base, "service.yaml")) if d.get("kind") == "Service"]
    deployment_name = (deployment.get("metadata") or {}).get("name")
    if params.get("k8sDeploymentName") != deployment_name:
        result.error(f"k8sDeploymentName {params.get('k8sDeploymentName')!r} != deploy/base Deployment {deployment_name!r}")
    containers = ((deployment.get("spec") or {}).get("template") or {}).get("spec", {}).get("containers", [])
    if not containers or containers[0].get("name") != service:
        result.error("the first container must be named after serviceName (VerifyRollout reads containers[0])")
    k8s_service = params.get("k8sServiceName") or params.get("k8sDeploymentName")
    match = next((s for s in services if (s.get("metadata") or {}).get("name") == k8s_service), None)
    if match is None:
        result.error(f"k8sServiceName {k8s_service!r} has no Service in deploy/base")
    else:
        ports = [str(p.get("port")) for p in (match.get("spec") or {}).get("ports", [])]
        port = str(params.get("k8sServicePort", (declared.get("k8sServicePort") or {}).get("default")))
        if port not in ports:
            result.error(f"k8sServicePort {port} is not a port of Service {k8s_service} ({ports})")

    openapi_path = params.get("openApiPath", (declared.get("openApiPath") or {}).get("default"))
    app_js = os.path.join(repo_root, "src", "app.js")
    if os.path.isfile(app_js):
        with open(app_js, encoding="utf-8") as handle:
            if f"'{openapi_path}'" not in handle.read():
                result.error(f"the app does not serve openApiPath {openapi_path!r}")

    # ---- platform naming convention ------------------------------------------------
    sandbox = params.get("sandbox") or {}
    prod = params.get("prod") or {}
    if sandbox and sandbox.get("namespace") != service:
        result.error(f"sandbox.namespace must be {service!r} so branches land in {service}-<branch>")
    if prod and prod.get("namespace") != f"{service}-prod":
        result.error(f"prod.namespace must be {service}-prod")
    if params.get("gitOpsManifestRoot") != "gitops/apps":
        result.error("gitOpsManifestRoot must be gitops/apps (the folder the platform's ApplicationSets watch)")

    prod_branches = params.get("prodBranches", (declared.get("prodBranches") or {}).get("default", []))
    triggers = ((pipeline.get("trigger") or {}).get("branches") or {}).get("include", [])
    for branch in triggers:
        if "*" in branch:
            result.error(f"trigger branch {branch!r}: wildcards would deploy branches that have no GitOps folder")
    if params.get("signImages"):
        for name, destination in (("sandbox", sandbox), ("prod", prod)):
            if not (destination.get("keyVaultName") and destination.get("cosignKeyName")):
                result.error(f"signImages needs {name}.keyVaultName and {name}.cosignKeyName")
    result.mapping = [
        (b, "prod" if b in prod_branches else "sandbox",
         f"{service}-prod" if b in prod_branches else f"{service}-{b.lower()}",
         f"gitops/apps/{service}/prod" if b in prod_branches else f"gitops/apps/{service}/sandbox/{b.lower()}")
        for b in triggers if "*" not in b
    ]
    return result


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo-root", default=os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))
    parser.add_argument("--template", help="read the template from this file instead of GitHub")
    args = parser.parse_args(argv)

    pipeline = load_yaml(os.path.join(args.repo_root, "azure-pipelines.yml"))
    if args.template:
        template_text = open(args.template, encoding="utf-8").read()
        source = args.template
    else:
        repo = next(r for r in pipeline["resources"]["repositories"] if r["repository"] == "templates")
        template_text = fetch_template(repo["name"], repo["ref"])
        source = f"{repo['name']}@{repo['ref']}"

    result = check(pipeline, yaml.safe_load(template_text), args.repo_root)
    annotate = bool(os.environ.get("GITHUB_ACTIONS"))
    for message in result.warnings:
        print(f"::warning::{message}" if annotate else f"WARNING {message}")
    for message in result.errors:
        print(f"::error::{message}" if annotate else f"ERROR {message}")
    print(f"Template: {source}")
    for branch, destination, namespace, folder in result.mapping:
        print(f"  {branch:<6} -> {destination:<7} namespace {namespace:<18} manifest {folder}/deployment.yaml")
    print(f"pipeline contract: {len(result.errors)} error(s), {len(result.warnings)} warning(s)")
    return 1 if result.errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
