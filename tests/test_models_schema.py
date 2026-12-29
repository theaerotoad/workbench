"""Structural tests for the v2 models registry (envelope, normalizer, roles, gateway).

Behavioural tests live in test_models_settings.html (real browser harness importing
models.js with stubbed host globals); Pyodide cannot execute ES modules/DOM.
"""
import os
import unittest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
JS = lambda *p: os.path.join(_ROOT, "unpacked", "js", *p)


def read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


MODELS_JS = read(JS("models.js"))
CONSTANTS_JS = read(JS("constants.js"))
FS_CORE_JS = read(JS("fs_core.js"))
REMOTE_JS = read(JS("remote_store.js"))
CHAT_MODELS_JS = read(JS("modules", "chat_models.js"))
TASK_RUNNER_JS = read(JS("modules", "task_runner.js"))


class TestEnvelopeAndNormalizer(unittest.TestCase):
    def test_runtime_array_invariant(self):
        self.assertIn("let MODEL_PROVIDERS = [];", CONSTANTS_JS)
        self.assertIn("let MODEL_DEFAULTS = {};", CONSTANTS_JS)
        # modelsFileContent serializes the envelope from the two globals.
        self.assertIn("_modelsEnvelope(providers === undefined ? MODEL_PROVIDERS : providers", MODELS_JS)
        self.assertIn('"version"', MODELS_JS)

    def test_normalizer_exists_and_is_pure(self):
        self.assertIn("function normalizeOrMigrateModelsData(raw, source)", MODELS_JS)
        self.assertIn("fromVersion === 1", MODELS_JS)
        self.assertIn("window.normalizeOrMigrateModelsData", MODELS_JS)

    def test_no_type_inference_on_migration(self):
        # Migration defaults every model to llm; no name-based type heuristics.
        start = MODELS_JS.index("function normalizeOrMigrateModelsData")
        end = MODELS_JS.index("function stashModelsV1Backup", start)
        body = MODELS_JS[start:end]
        self.assertIn("nm.type = 'llm'", body)
        self.assertNotIn("whisper", body.lower())
        self.assertNotIn("flux", body.lower())

    def test_is_valid_is_pure_predicate(self):
        self.assertIn("function isValidProvidersShape(data)", MODELS_JS)
        idx = MODELS_JS.index("function isValidProvidersShape")
        body = MODELS_JS[idx:idx + 600]
        self.assertNotIn("normalizeOrMigrateModelsData", body)

    def test_coordinator_and_backup(self):
        self.assertIn("function applyModelRegistry(providers, defaults)", MODELS_JS)
        self.assertIn("async function adoptModelsFromText(rawText, source)", MODELS_JS)
        self.assertIn("models_json_v1_backup", MODELS_JS)
        self.assertNotIn("models.json.v1.bak", MODELS_JS)
        self.assertIn("function persistModelsToSource", MODELS_JS)

    def test_save_models_writes_envelope(self):
        self.assertIn("JSON.stringify(_modelsEnvelope(MODEL_PROVIDERS, MODEL_DEFAULTS))", MODELS_JS)
        self.assertIn("models_revision", MODELS_JS)


class TestRolesAndTypes(unittest.TestCase):
    def test_roles_defined(self):
        for key in ["primary", "title", "compression", "subagent", "type1", "image_gen", "image_edit", "tts", "stt"]:
            self.assertIn(f"key: '{key}'", CONSTANTS_JS)
        self.assertIn("const MODEL_TYPES = ['llm', 'type1', 'tts', 'stt', 'image_gen', 'image_edit', 'other'];", CONSTANTS_JS)

    def test_role_helpers(self):
        for fn in ["function getDefaultModel", "function setDefaultModel", "function getModelRole", "function getChatModelEntries"]:
            self.assertIn(fn, MODELS_JS)

    def test_type_filtered_entries(self):
        self.assertIn("function getAllModelEntries(opts)", MODELS_JS)
        self.assertIn("opts.types", MODELS_JS)
        # Fallbacks use llm-only entries, not entries[0] over all types.
        self.assertIn("getChatModelEntries().length ? getChatModelEntries()[0]", MODELS_JS)

    def test_displayname_precedence_and_identity(self):
        self.assertIn("displayName: m.displayName || shortenModelName(rawName)", MODELS_JS)
        self.assertIn("displayName is a label only, never identity", MODELS_JS)

    def test_primary_precedence(self):
        self.assertIn("getDefaultModel('primary')", MODELS_JS)


class TestParamResolution(unittest.TestCase):
    def test_resolver_and_apply(self):
        self.assertIn("function resolveModelParams(entry)", MODELS_JS)
        self.assertIn("function applyResolvedParamsToBody(body, resolved, opts)", MODELS_JS)
        self.assertIn("'max_completion_tokens'", MODELS_JS)
        self.assertIn("reserved", MODELS_JS.lower())

    def test_null_aware_pick(self):
        self.assertIn("!== undefined &&", MODELS_JS)

    def test_char_limit_min_rule(self):
        self.assertIn("Math.min(configured, Math.floor(learned * 0.95))", MODELS_JS)

    def test_rejected_params_self_heal(self):
        self.assertIn("model_rejected_params", MODELS_JS)
        self.assertIn("runGen.paramRetried", TASK_RUNNER_JS)
        self.assertIn("applyResolvedParamsToBody({}, runResolvedParams", TASK_RUNNER_JS)


class TestGatewayAndSecrets(unittest.TestCase):
    def test_fs_core_accepts_v2_and_unique_uuids(self):
        self.assertIn("window.normalizeOrMigrateModelsData", FS_CORE_JS)
        self.assertIn("Duplicate model uuid", FS_CORE_JS)
        self.assertIn("window.applyModelRegistry", FS_CORE_JS)

    def test_remote_envelope_secrets(self):
        self.assertIn("function stripModelsDataSecrets", REMOTE_JS)
        self.assertIn("function preserveModelsDataSecrets", REMOTE_JS)
        self.assertIn("delete d.customHeaders", REMOTE_JS)
        self.assertIn("delete params.extraBody", REMOTE_JS)

    def test_listmodels_widened(self):
        self.assertIn("type: e.type || 'llm', displayName: e.displayName", CONSTANTS_JS)

    def test_timeout_cap_raised(self):
        self.assertIn("Math.min(ms, 600000)", CONSTANTS_JS)

    def test_tool_may_use_role_default(self):
        reg = read(JS("modules", "tools_registry.js"))
        self.assertIn("def.defaultRole", reg)
        self.assertIn("window.getDefaultModel(def.defaultRole)", reg)

    def test_dead_config_removed(self):
        self.assertNotIn("'image-size-guard-enabled'", CONSTANTS_JS)


class TestUI(unittest.TestCase):
    def test_flat_list_and_roles(self):
        self.assertIn("Default Roles", CHAT_MODELS_JS)
        self.assertIn("_wireModelList", CHAT_MODELS_JS)
        self.assertIn("_wireProviderEditor", CHAT_MODELS_JS)
        self.assertIn("_wireModelInspector", CHAT_MODELS_JS)
        self.assertIn("mm-filter-pill", CHAT_MODELS_JS)

    def test_rekey_helpers(self):
        self.assertIn("_mmRekeySelection", CHAT_MODELS_JS)
        self.assertIn("selected_model_${wsKey}", CHAT_MODELS_JS)

    def test_mm_new_provider_v2(self):
        self.assertIn("id: newModelUuid()", CHAT_MODELS_JS)


if __name__ == "__main__":
    unittest.main()
