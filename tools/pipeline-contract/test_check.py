"""Unit tests for the pipeline contract check. Run: python -m unittest discover -s tools/pipeline-contract"""

import copy
import os
import sys
import unittest

import yaml

HERE = os.path.dirname(__file__)
sys.path.insert(0, HERE)
import check  # noqa: E402

ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
with open(os.path.join(HERE, "fixtures", "template-parameters.yml"), encoding="utf-8") as handle:
    TEMPLATE = yaml.safe_load(handle)
with open(os.path.join(ROOT, "azure-pipelines.yml"), encoding="utf-8") as handle:
    PIPELINE = yaml.safe_load(handle)


class ContractTest(unittest.TestCase):
    def run_check(self, mutate=None):
        pipeline = copy.deepcopy(PIPELINE)
        if mutate:
            mutate(pipeline)
        return check.check(pipeline, TEMPLATE, ROOT)

    def assertError(self, pattern, mutate):
        errors = self.run_check(mutate).errors
        self.assertTrue(any(pattern in e for e in errors), f"expected {pattern!r} in {errors}")

    @staticmethod
    def params(pipeline):
        return pipeline["extends"]["parameters"]

    def test_real_pipeline_passes(self):
        result = self.run_check()
        self.assertEqual(result.errors, [])
        self.assertEqual(
            [m[:3] for m in result.mapping],
            [("dev", "sandbox", "orders-api-dev"), ("main", "prod", "orders-api-prod")],
        )

    def test_unknown_parameter(self):
        self.assertError("'imageTag' is not declared", lambda p: self.params(p).update(imageTag="1"))

    def test_wrong_type(self):
        self.assertError("'signImages' must be a boolean", lambda p: self.params(p).update(signImages="false"))

    def test_value_not_allowed(self):
        self.assertError("'appType' must be one of", lambda p: self.params(p).update(appType="node"))

    def test_missing_required(self):
        self.assertError("required parameter 'containerRegistry'", lambda p: self.params(p).pop("containerRegistry"))

    def test_destination_keys(self):
        self.assertError("prod is missing keys", lambda p: self.params(p)["prod"].pop("aksClusterName"))
        self.assertError("sandbox has keys the template ignores", lambda p: self.params(p)["sandbox"].update(region="x"))

    def test_templates_must_be_pinned_to_a_tag(self):
        def unpin(p):
            p["resources"]["repositories"][0]["ref"] = "refs/heads/main"
        self.assertError("pinned to a release tag", unpin)

    def test_extends_target(self):
        self.assertError("extends.template must be", lambda p: p["extends"].update(template="other.yml@templates"))

    def test_gitops_alias(self):
        self.assertError("has no matching resources", lambda p: self.params(p).update(gitOpsRepoAlias="nope"))

    def test_names_must_match_manifests(self):
        self.assertError("k8sDeploymentName 'orders'", lambda p: self.params(p).update(k8sDeploymentName="orders"))
        self.assertError("k8sServiceName 'svc'", lambda p: self.params(p).update(k8sServiceName="svc"))
        self.assertError("k8sServicePort 8080", lambda p: self.params(p).update(k8sServicePort="8080"))
        self.assertError("first container", lambda p: self.params(p).update(serviceName="orders"))

    def test_openapi_path_must_be_served(self):
        self.assertError("does not serve openApiPath", lambda p: self.params(p).update(openApiPath="/swagger.json"))

    def test_registry_name(self):
        self.assertError("must be an ACR name", lambda p: self.params(p).update(containerRegistry="My-Registry"))
        result = self.run_check()
        self.assertTrue(any("placeholder" in w for w in result.warnings))

    def test_namespace_convention(self):
        self.assertError("sandbox.namespace must be", lambda p: self.params(p)["sandbox"].update(namespace="orders"))
        self.assertError("prod.namespace must be", lambda p: self.params(p)["prod"].update(namespace="prod"))
        self.assertError("gitOpsManifestRoot must be", lambda p: self.params(p).update(gitOpsManifestRoot="apps"))

    def test_wildcard_trigger(self):
        self.assertError("wildcards", lambda p: p["trigger"]["branches"]["include"].append("feature/*"))

    def test_signing_needs_keys(self):
        self.assertError("signImages needs sandbox.keyVaultName", lambda p: self.params(p).update(signImages=True))


if __name__ == "__main__":
    unittest.main()
