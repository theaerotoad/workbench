"""Structural tests for the Skills external-source feature.

The Skills Available pane can now point at a server endpoint (default
/api/skills, same { enabled, skills } shape) or a GitHub repo, mirroring
the tool/viewer browse sources. The GitHub path walks one level below the
base path and treats each directory containing a SKILL.md as a skill.
"""

import os
import sys
import unittest

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, _ROOT)

JS = lambda *p: os.path.join(_ROOT, "unpacked/js", *p)


def read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


TEMPLATE = read(os.path.join(_ROOT, "unpacked/index.template.html"))
SKILLS_UI = read(JS("modules/skills_ui.js"))
CONSTANTS = read(JS("constants.js"))
SETTINGS_MODAL = read(JS("modules/settings_modal.js"))


class TestSkillsSourceConfig(unittest.TestCase):
    def test_default_skills_source_constant(self):
        self.assertIn("const DEFAULT_SKILLS_SOURCE = '/api/skills';", CONSTANTS)
        self.assertIn("window.DEFAULT_SKILLS_SOURCE = DEFAULT_SKILLS_SOURCE;", CONSTANTS)
        self.assertIn("DEFAULT_SKILLS_SOURCE", CONSTANTS.split("export {")[-1])

    def test_location_input_in_template(self):
        self.assertIn('id="skills-browse-location"', TEMPLATE)
        self.assertIn('id="skills-browse-location-reset"', TEMPLATE)
        self.assertIn('placeholder="/api/skills"', TEMPLATE)
        # The input lives in the Available (remote) pane.
        remote_start = TEMPLATE.index('id="skills-remote-pane"')
        installed_start = TEMPLATE.index('id="skills-installed-pane"')
        self.assertLess(TEMPLATE.index('id="skills-browse-location"'), installed_start)
        self.assertGreater(TEMPLATE.index('id="skills-browse-location"'), remote_start)


class TestSkillsSourceParsing(unittest.TestCase):
    def test_parse_skills_source_handles_all_forms(self):
        for needle in (
            "parseSkillsSource",
            "skillsGithubSource",
            "github\\.com",
            "api\\.github\\.com",
            "owner/repo@branch",
            "type: 'github'",
            "type: 'server'",
        ):
            self.assertIn(needle, SKILLS_UI, needle)

    def test_location_persisted_like_tools(self):
        self.assertIn("skills_browse_location", SKILLS_UI)
        self.assertIn("lsSafeSet('skills_browse_location'", SKILLS_UI)

    def test_controller_hydrates_location_input(self):
        self.assertIn("skills-browse-location", SETTINGS_MODAL)
        self.assertIn("skills_browse_location", SETTINGS_MODAL)
        self.assertIn("DEFAULT_SKILLS_SOURCE", SETTINGS_MODAL)

    def test_exports(self):
        self.assertIn("window.parseSkillsSource = parseSkillsSource;", SKILLS_UI)
        self.assertIn("window.getSkillsBrowseLocation = getSkillsBrowseLocation;", SKILLS_UI)


class TestSkillsSourceFetching(unittest.TestCase):
    def test_server_path_uses_base_url_file_endpoint(self):
        self.assertIn("loadServerSkillsCatalog", SKILLS_UI)
        self.assertIn("/file?dir=", SKILLS_UI)
        # No hardcoded /api/skills fetch remains in the catalog loader.
        self.assertNotIn("fetch('/api/skills'", SKILLS_UI)

    def test_github_path_walks_one_level_and_requires_skill_md(self):
        self.assertIn("loadGithubSkillsCatalog", SKILLS_UI)
        self.assertIn("buildGithubSkill", SKILLS_UI)
        self.assertIn("collectGithubSkillFiles", SKILLS_UI)
        self.assertIn("/^skill\\.md$/i", SKILLS_UI)
        self.assertIn("IGNORED_SKILL_DIRS", SKILLS_UI)
        # Name/description come from frontmatter via the shared parser.
        self.assertIn("window.parseSkillFile", SKILLS_UI)

    def test_github_import_uses_download_urls(self):
        self.assertIn("download_url", SKILLS_UI)
        self.assertIn("raw.githubusercontent.com", SKILLS_UI)


if __name__ == "__main__":
    unittest.main()
