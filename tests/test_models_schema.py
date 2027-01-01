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
TOOLS_UI_JS = read(JS("modules", "tools_ui.js"))
SPEECH_TOOL_JS = read(os.path.join(_ROOT, "jsutils", "speech_to_text.js"))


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


class TestThinkingLevelPerModel(unittest.TestCase):
    def test_resolve_reasoning_effort_for_entry(self):
        self.assertIn("function resolveReasoningEffortForEntry(entry, explicitEffort)", MODELS_JS)
        self.assertIn("window.resolveReasoningEffortForEntry", MODELS_JS)
        self.assertIn("reasoningEffort: _pickParam(mp, pd, 'reasoningEffort')", MODELS_JS)

    def test_apply_resolved_params_emits_reasoning_effort(self):
        start = MODELS_JS.index("function applyResolvedParamsToBody")
        body = MODELS_JS[start:MODELS_JS.index("function getEffortOptions", start)]
        self.assertIn("resolveReasoningEffortForEntry", body)
        self.assertIn("out.reasoning_effort", body)
        self.assertIn("rejected.has('reasoning_effort')", body)

    def test_get_effort_options_parameterized(self):
        self.assertIn("function getEffortOptions(providerName, modelName)", MODELS_JS)

    def test_error_self_heal_retargets_per_model(self):
        start = MODELS_JS.index("function handleReasoningEffortError")
        body = MODELS_JS[start:MODELS_JS.index("function getCurrentModelInfo", start)]
        self.assertIn("entry._model.params.reasoningEffort", body)
        self.assertNotIn("renderEffortDropdown", body)
        self.assertNotIn("setReasoningEffort(", body)

    def test_prompt_bar_control_removed(self):
        template = read(os.path.join(_ROOT, "unpacked", "index.template.html"))
        self.assertNotIn('id="effort-group"', template)
        self.assertNotIn("renderEffortDropdown", MODELS_JS)
        self.assertNotIn("openEffortSelect", CHAT_MODELS_JS)
        self.assertNotIn("effortSelectBtn", read(JS("dom.js")))
        self.assertNotIn("_effortSelectState", read(JS("state_manager.js")))
        self.assertNotIn("effort-select", read(os.path.join(_ROOT, "unpacked", "styles", "prompt.css")))

    def test_inspector_and_provider_thinking_selects(self):
        self.assertIn('data-mparam="reasoningEffort"', CHAT_MODELS_JS)
        self.assertIn('data-pdefault="reasoningEffort"', CHAT_MODELS_JS)
        self.assertIn("_mmEffortOptionsHtml", CHAT_MODELS_JS)
        self.assertIn("mm-effort-clear", CHAT_MODELS_JS)

    def test_request_paths_use_shared_resolution(self):
        self.assertNotIn("getReasoningEffortWireValue()", TASK_RUNNER_JS)
        self.assertIn("applyResolvedParamsToBody({}, runResolvedParams", TASK_RUNNER_JS)
        llm = read(JS("modules", "llm_client.js"))
        self.assertNotIn("_resolveEffortForModel", llm)
        self.assertIn("explicitEffort: effort", llm)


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
        normalize = TOOLS_UI_JS.split("function normalizeToolSetting(raw)", 1)[1].split("// --- AST_EXPORTS_START ---", 1)[0]
        self.assertIn("type === 'model'", normalize)
        self.assertIn("entry.defaultRole = raw.defaultRole.trim()", normalize)
        self.assertIn('defaultRole: "stt"', SPEECH_TOOL_JS)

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

    def test_topbar_layout_and_back_navigation(self):
        template = read(os.path.join(_ROOT, "unpacked", "index.template.html"))
        self.assertIn('<div id="mm-topbar">', template)
        self.assertNotIn('<div id="mm-sidebar">', template)
        self.assertIn("function _mmGoBackToList()", CHAT_MODELS_JS)
        # Back buttons are wired to the shared back helper, not dead-end classes.
        self.assertIn("back.addEventListener('click', _mmGoBackToList)", CHAT_MODELS_JS)
        # Chips filter the list; the gear button opens the provider editor.
        self.assertIn("mm-provider-edit-btn", CHAT_MODELS_JS)
        css = read(os.path.join(_ROOT, "unpacked", "styles", "tool-models-modal.css"))
        self.assertIn("#mm-topbar", css)
        self.assertNotIn("#models-modal:not(.mm-detail-open) #mm-detail { display: none; }", css)
        self.assertNotIn(".mm-back-btn { display: none; }", css)
        # Default Roles are foldable (collapsed by default) and the model list is a grid.
        self.assertIn("mm-roles-toggle", CHAT_MODELS_JS)
        self.assertIn("rolesOpen: false", CHAT_MODELS_JS)
        self.assertIn(".mm-role-list", css)
        self.assertIn("grid-template-columns: 64px minmax(0, 1fr) auto 16px", css)

    def test_make_default_subtle_ui(self):
        # Per-model default assignment: chips with x + one "Make Default..." menu,
        # not a repeated dropdown per role.
        self.assertIn("_mmMakeDefaultHtml", CHAT_MODELS_JS)
        self.assertIn("mm-make-default-select", CHAT_MODELS_JS)
        self.assertIn("Make Default…", CHAT_MODELS_JS)
        self.assertIn("mm-default-chip-x", CHAT_MODELS_JS)
        self.assertNotIn("${_mmRoleOptionsHtml(m.uuid)}", CHAT_MODELS_JS)
        css = read(os.path.join(_ROOT, "unpacked", "styles", "tool-models-modal.css"))
        self.assertIn(".mm-default-chip", css)
        # The Default Roles fold uses the same chip pattern: assigned roles show
        # the model as a removable chip, and one "Assign Default…" picker covers
        # every role (grouped) instead of a row per role.
        self.assertIn("_mmDefaultRolesHtml", CHAT_MODELS_JS)
        self.assertIn("mm-assign-default-select", CHAT_MODELS_JS)
        self.assertIn("data-unassign-role", CHAT_MODELS_JS)
        self.assertIn("Assign Default…", CHAT_MODELS_JS)
        self.assertIn("<optgroup", CHAT_MODELS_JS)
        self.assertNotIn("_mmRoleOptionsHtml", CHAT_MODELS_JS)
        self.assertNotIn("mm-role-select", CHAT_MODELS_JS)
        self.assertNotIn("mm-assign-role-select", CHAT_MODELS_JS)
        self.assertIn(".mm-assign-default-select", css)
        # Models cannot be reassigned between providers from the inspector.
        self.assertNotIn('data-field="providerIdx"', CHAT_MODELS_JS)
        self.assertNotIn("field === 'providerIdx'", CHAT_MODELS_JS)

    def test_subagent_model_picker_in_subagents_tab(self):
        # The Subagents tab picks the subagent model directly (llm-only shared
        # picker), writing through to the 'subagent' role default.
        dialogs = read(JS("modules", "ui_dialogs.js"))
        self.assertIn("settings-subagent-model-btn", dialogs)
        self.assertIn("openToolModelPicker", dialogs)
        self.assertIn("setDefaultModel('subagent'", dialogs)
        self.assertIn("types: ['llm']", dialogs)
        # The Models pane is only a fallback when the picker is unavailable.
        self.assertIn("typeof window.openToolModelPicker !== 'function'", dialogs)
        perms = read(JS("modules", "tools_permissions.js"))
        self.assertIn("P.types", perms)
        self.assertIn("P.types.includes(e.type)", perms)

    def test_inspector_params_are_type_appropriate(self):
        # Sampling params only render for chat-like types; vision only for
        # chat-like types and image_edit. Stored values are hidden, not deleted.
        self.assertIn("showSampling", CHAT_MODELS_JS)
        self.assertIn("showVision", CHAT_MODELS_JS)
        self.assertIn("No parameters apply to this model type.", CHAT_MODELS_JS)
        self.assertIn("mm-model-id-wrap", CHAT_MODELS_JS)
        self.assertIn("mm-model-id-search", CHAT_MODELS_JS)
        css = read(os.path.join(_ROOT, "unpacked", "styles", "tool-models-modal.css"))
        self.assertIn(".mm-model-id-wrap", css)
        self.assertIn(".mm-model-id-search", css)
        # The "no roles" fallback only appears when nothing is assigned or
        # assignable, not when the model's only role is already taken.
        self.assertIn("(!chips && !menu)", CHAT_MODELS_JS)
        # The shared model picker search input must not paint near-black in medium.
        medium = read(os.path.join(_ROOT, "unpacked", "styles", "theme-medium.css"))
        self.assertIn("html.theme-medium #tool-model-search", medium)

    def test_medium_theme_active_chip_legible(self):
        medium = read(os.path.join(_ROOT, "unpacked", "styles", "theme-medium.css"))
        self.assertIn("html.theme-medium .mm-provider-item.active .mm-provider-item-name", medium)
        self.assertIn("html.theme-medium .mm-provider-item.active{color:var(--fg)}", medium)

    def test_provider_chip_button_reset_and_compact_defaults(self):
        # The "All" chip is a <button>: UA chrome must be reset or it paints dark navy.
        css = read(os.path.join(_ROOT, "unpacked", "styles", "tool-models-modal.css"))
        self.assertIn("appearance: none; -webkit-appearance: none;", css)
        self.assertIn(".mm-pdefaults", css)
        self.assertIn("mm-pdefaults", CHAT_MODELS_JS)
        self.assertIn("data-pdefault=\"temperature\"", CHAT_MODELS_JS)


if __name__ == "__main__":
    unittest.main()
