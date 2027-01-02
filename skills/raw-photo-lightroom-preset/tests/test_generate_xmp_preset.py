from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import io
import json
import re
import tempfile
import unittest
import uuid
import xml.etree.ElementTree as ET
from pathlib import Path


SKILL_DIR = Path(__file__).resolve().parents[1]
SCRIPT_PATH = SKILL_DIR / "scripts" / "generate_xmp_preset.py"
SPEC = importlib.util.spec_from_file_location("generate_xmp_preset", SCRIPT_PATH)
assert SPEC and SPEC.loader
GEN = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GEN)

CRS = "http://ns.adobe.com/camera-raw-settings/1.0/"
RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#"


class GeneratorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.catalog = GEN.load_catalog()

    def render(self, style: str = "neutral-natural", **kwargs: object) -> str:
        return GEN.render_xmp(
            self.catalog,
            style,
            "Test Preset",
            "Codex Test",
            **kwargs,
        )

    def test_all_styles_generate_and_parse(self) -> None:
        for style in self.catalog["styles"]:
            ET.fromstring(self.render(style))

    def test_uuid_is_valid_and_unique(self) -> None:
        first = ET.fromstring(self.render())
        second = ET.fromstring(self.render())
        key = f"{{{CRS}}}UUID"
        first_id = next(first.iter(f"{{{RDF}}}Description")).attrib[key]
        second_id = next(second.iter(f"{{{RDF}}}Description")).attrib[key]
        self.assertNotEqual(first_id, second_id)
        uuid.UUID(first_id)
        uuid.UUID(second_id)

    def test_xml_escapes_metadata(self) -> None:
        xml = GEN.render_xmp(self.catalog, "neutral-natural", "A & B <Test>", "G & G")
        root = ET.fromstring(xml)
        name = root.find(f".//{{{CRS}}}Name/{{{RDF}}}Alt/{{{RDF}}}li")
        self.assertEqual(name.text, "A & B <Test>")

    def test_defaults_do_not_reset_profile_wb_or_lens(self) -> None:
        root = ET.fromstring(self.render())
        attrs = next(root.iter(f"{{{RDF}}}Description")).attrib
        for key in ("Profile", "WhiteBalance", "LensProfileEnable", "RemoveChromaticAberration"):
            self.assertNotIn(f"{{{CRS}}}{key}", attrs)

    def test_unknown_key_is_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, "Unsupported"):
            GEN.parse_assignments(["TotallyMadeUpSetting=999"])

    def test_invalid_numeric_type_and_range_are_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, "expects a number"):
            GEN.parse_assignments(["Exposure2012=abc"])
        with self.assertRaisesRegex(ValueError, "between"):
            GEN.parse_assignments(["HueAdjustmentOrange=900"])

    def test_duplicate_override_is_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            GEN.parse_assignments(["Exposure2012=0.2", "Exposure2012=0.3"])

    def test_tone_curve_uses_rdf_sequence(self) -> None:
        overrides = GEN.parse_assignments(["ToneCurvePV2012=0,0;128,126;255,255"])
        root = ET.fromstring(self.render(overrides=overrides))
        points = root.findall(
            f".//{{{CRS}}}ToneCurvePV2012/{{{RDF}}}Seq/{{{RDF}}}li"
        )
        self.assertEqual([point.text for point in points], ["0, 0", "128, 126", "255, 255"])
        description = next(root.iter(f"{{{RDF}}}Description"))
        self.assertNotIn(f"{{{CRS}}}ToneCurvePV2012", description.attrib)

    def test_unicode_metadata_requires_opt_in(self) -> None:
        with self.assertRaisesRegex(ValueError, "ASCII-safe"):
            GEN.validate_metadata("畢業典禮", "name", allow_unicode=False)
        self.assertEqual(
            GEN.validate_metadata("畢業典禮", "name", allow_unicode=True),
            "畢業典禮",
        )

    def test_output_must_be_xmp_and_original_hash_is_unchanged(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            raw = Path(temp) / "DSC_0001.NEF"
            raw.write_bytes(b"fake raw bytes")
            before = hashlib.sha256(raw.read_bytes()).hexdigest()
            with self.assertRaisesRegex(ValueError, r"\.xmp"):
                GEN.atomic_write(raw, self.render())
            after = hashlib.sha256(raw.read_bytes()).hexdigest()
            self.assertEqual(before, after)

    def test_existing_output_requires_force(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "preset.xmp"
            output.write_text("old", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "already exists"):
                GEN.atomic_write(output, self.render())
            self.assertEqual(output.read_text(encoding="utf-8"), "old")
            GEN.atomic_write(output, self.render(), force=True)
            ET.fromstring(output.read_text(encoding="utf-8"))

    def test_force_still_refuses_photo_sidecar(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            raw = Path(temp) / "DSC_0001.NEF"
            sidecar = Path(temp) / "DSC_0001.xmp"
            raw.write_bytes(b"raw")
            sidecar.write_text("existing sidecar", encoding="utf-8")
            before = hashlib.sha256(sidecar.read_bytes()).hexdigest()
            with self.assertRaisesRegex(ValueError, "sidecar"):
                GEN.atomic_write(sidecar, self.render(), force=True)
            self.assertEqual(before, hashlib.sha256(sidecar.read_bytes()).hexdigest())

    def test_force_refuses_full_name_sidecar(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            raw = Path(temp) / "DSC_0001.NEF"
            sidecar = Path(temp) / "DSC_0001.NEF.xmp"
            raw.write_bytes(b"raw")
            sidecar.write_text("existing sidecar", encoding="utf-8")
            before = hashlib.sha256(sidecar.read_bytes()).hexdigest()
            with self.assertRaisesRegex(ValueError, "sidecar"):
                GEN.atomic_write(sidecar, self.render(), force=True)
            self.assertEqual(before, hashlib.sha256(sidecar.read_bytes()).hexdigest())

    def test_force_refuses_sidecar_for_less_common_raw_extensions(self) -> None:
        for extension in (".crw", ".mrw", ".rwl", ".sr2", ".x3f", ".gpr"):
            with tempfile.TemporaryDirectory() as temp:
                raw = Path(temp) / f"IMG_1{extension}"
                sidecar = Path(temp) / "IMG_1.xmp"
                raw.write_bytes(b"raw")
                sidecar.write_text("existing sidecar", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "sidecar"):
                    GEN.atomic_write(sidecar, self.render(), force=True)
                self.assertEqual(sidecar.read_text(encoding="utf-8"), "existing sidecar")

    def test_force_refuses_symlinked_output(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "real.xmp"
            target.write_text("original", encoding="utf-8")
            link = Path(temp) / "link.xmp"
            link.symlink_to(target)
            with self.assertRaisesRegex(ValueError, "symbolic-link"):
                GEN.atomic_write(link, self.render(), force=True)
            self.assertEqual(target.read_text(encoding="utf-8"), "original")

    def test_control_characters_are_rejected(self) -> None:
        for field in ("name", "group"):
            with self.assertRaisesRegex(ValueError, "control characters"):
                GEN.validate_metadata("Bad\x01Name", field, False)
            with self.assertRaisesRegex(ValueError, "control characters"):
                GEN.validate_metadata("Bad\x01Name", field, True)

    def test_grayscale_preset_declares_a_monochrome_treatment(self) -> None:
        root = ET.fromstring(self.render(overrides={"ConvertToGrayscale": "True"}))
        description = root.find(f"{{{RDF}}}RDF/{{{RDF}}}Description")
        assert description is not None
        self.assertEqual(description.get(f"{{{CRS}}}ConvertToGrayscale"), "True")
        self.assertEqual(description.get(f"{{{CRS}}}Treatment"), "Black & White")
        self.assertEqual(description.get(f"{{{CRS}}}SupportsMonochrome"), "True")
        self.assertEqual(description.get(f"{{{CRS}}}SupportsColor"), "False")

    def test_colour_preset_keeps_the_colour_treatment(self) -> None:
        root = ET.fromstring(self.render())
        description = root.find(f"{{{RDF}}}RDF/{{{RDF}}}Description")
        assert description is not None
        self.assertEqual(description.get(f"{{{CRS}}}Treatment"), "Color")
        self.assertEqual(description.get(f"{{{CRS}}}SupportsMonochrome"), "False")

    def test_sidecar_detection_is_case_insensitive(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            raw = Path(temp) / "DSC_0002.NEF"
            raw.write_bytes(b"raw")
            sidecar = Path(temp) / "dsc_0002.xmp"
            with self.assertRaisesRegex(ValueError, "sidecar"):
                GEN.atomic_write(sidecar, self.render())

    def test_modifier_is_composable(self) -> None:
        root = ET.fromstring(
            self.render(
                style="graduation-documentary",
                modifiers=["low-light-noise-controlled"],
            )
        )
        attrs = next(root.iter(f"{{{RDF}}}Description")).attrib
        self.assertEqual(attrs[f"{{{CRS}}}LuminanceSmoothing"], "15")
        self.assertEqual(attrs[f"{{{CRS}}}Contrast2012"], "12")
        self.assertEqual(attrs[f"{{{CRS}}}SharpenRadius"], "1.0")

    def test_non_finite_numeric_values_are_rejected(self) -> None:
        for raw_value in ("nan", "inf", "-inf"):
            with self.assertRaisesRegex(ValueError, "finite number"):
                GEN.parse_assignments([f"Exposure2012={raw_value}"])

    def test_boolean_curve_coordinates_are_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, "Invalid point"):
            GEN.parse_curve([[True, 0], [255, 255]], "ToneCurvePV2012")

    def test_control_chars_and_length_limits_in_settings_are_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, "control characters"):
            GEN.parse_assignments(["Profile=Bad\x00Profile"])
        with self.assertRaisesRegex(ValueError, "control characters"):
            GEN.parse_assignments(["CustomTag=Bad\x07Value"], unsafe=True)
        oversized = "A" * (GEN.MAX_SETTING_VALUE_LENGTH + 1)
        with self.assertRaisesRegex(ValueError, "at most"):
            GEN.parse_assignments([f"Profile={oversized}"])
        with self.assertRaisesRegex(ValueError, "at most"):
            GEN.parse_assignments([f"CustomTag={oversized}"], unsafe=True)

    def test_metadata_length_limit_is_enforced(self) -> None:
        oversized = "P" * (GEN.MAX_METADATA_LENGTH + 1)
        with self.assertRaisesRegex(ValueError, "at most"):
            GEN.validate_metadata(oversized, "name", allow_unicode=False)

    def test_symlinked_catalog_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            real_catalog = Path(temp) / "styles.json"
            real_catalog.write_text(
                (SKILL_DIR / "references" / "styles.json").read_text(encoding="utf-8"),
                encoding="utf-8",
            )
            link = Path(temp) / "styles-link.json"
            link.symlink_to(real_catalog)
            with self.assertRaisesRegex(ValueError, "symbolic-link"):
                GEN.load_catalog(link)

    def test_catalog_paths_and_siblings_are_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            catalog_dir = Path(temp) / "synthetic.lrcat-data"
            catalog_dir.mkdir()
            with self.assertRaisesRegex(ValueError, "catalog"):
                GEN.atomic_write(catalog_dir / "preset.xmp", self.render(), force=True)

            sibling_dir = Path(temp) / "with-catalog"
            sibling_dir.mkdir()
            (sibling_dir / "fake.lrcat").write_bytes(b"")
            with self.assertRaisesRegex(ValueError, "catalog"):
                GEN.atomic_write(sibling_dir / "preset.xmp", self.render(), force=True)

    def test_null_byte_in_output_path_is_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, "control characters"):
            GEN.validate_output_path(Path("bad\x00preset.xmp"), force=False)

    def test_symlinked_parent_with_photo_sidecar_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            real_dir = Path(temp) / "real"
            real_dir.mkdir()
            (real_dir / "SYNTH_0001.DNG").write_bytes(b"synthetic raw")
            linked_dir = Path(temp) / "linked"
            linked_dir.symlink_to(real_dir)
            with self.assertRaisesRegex(ValueError, "sidecar"):
                GEN.atomic_write(linked_dir / "SYNTH_0001.xmp", self.render(), force=True)


class DocumentationAccessibilityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.catalog = GEN.load_catalog()

    def test_skill_markdown_structure_and_frontmatter(self) -> None:
        content = (SKILL_DIR / "SKILL.md").read_text(encoding="utf-8")
        self.assertTrue(content.startswith("---\n"), "SKILL.md must start with YAML frontmatter")
        parts = content.split("---\n", 2)
        self.assertEqual(len(parts), 3, "SKILL.md frontmatter must be closed")
        self.assertRegex(parts[1], r"(?m)^name:\s+\S+")
        self.assertRegex(parts[1], r"(?m)^description:\s+\S+")

        lines = parts[2].splitlines()
        in_fence = False
        heading_levels: list[int] = []
        for line in lines:
            if line.strip().startswith("```"):
                in_fence = not in_fence
                continue
            if in_fence:
                continue
            match = re.match(r"^(#{1,6})\s*(.*)$", line)
            if match:
                title = match.group(2).strip()
                self.assertTrue(title, f"Empty heading found in SKILL.md: {line!r}")
                heading_levels.append(len(match.group(1)))

        self.assertFalse(in_fence, "SKILL.md has an unclosed code fence")
        self.assertEqual(heading_levels[0], 1, "SKILL.md must start with an H1 heading")
        for previous, current in zip(heading_levels, heading_levels[1:]):
            self.assertLessEqual(
                current - previous,
                1,
                f"Heading level jumped from H{previous} to H{current} in SKILL.md",
            )

    def test_skill_markdown_references_exist(self) -> None:
        content = (SKILL_DIR / "SKILL.md").read_text(encoding="utf-8")
        refs = set(re.findall(r"`((?:references|scripts)/[A-Za-z0-9._-]+)`", content))
        self.assertTrue(refs, "SKILL.md should reference its bundled files")
        for rel_path in sorted(refs):
            target = SKILL_DIR / rel_path
            self.assertTrue(target.is_file(), f"Missing referenced file: {rel_path}")

    def test_all_skill_docs_are_utf8_clean_and_well_structured(self) -> None:
        doc_paths = [SKILL_DIR / "SKILL.md", *sorted((SKILL_DIR / "references").glob("*.md"))]
        for doc_path in doc_paths:
            text = doc_path.read_text(encoding="utf-8")
            self.assertTrue(text.strip(), f"{doc_path.name} must not be empty")
            for char in text:
                if char in ("\n", "\r"):
                    continue
                self.assertGreaterEqual(ord(char), 0x20, f"Control character in {doc_path.name}")
                self.assertNotEqual(ord(char), 0x7F, f"DEL character in {doc_path.name}")
            in_fence = False
            has_h1 = False
            for line in text.splitlines():
                if line.strip().startswith("```"):
                    in_fence = not in_fence
                    continue
                if not in_fence and re.match(r"^#\s+\S+", line):
                    has_h1 = True
            self.assertFalse(in_fence, f"Unclosed code fence in {doc_path.name}")
            self.assertTrue(has_h1, f"{doc_path.name} must include an H1 heading")

    def test_styles_catalog_provides_accessible_labels_and_intents(self) -> None:
        for collection_name in ("styles", "modifiers"):
            for item_id, item in self.catalog.get(collection_name, {}).items():
                self.assertTrue(
                    isinstance(item.get("display_name"), str) and item["display_name"].strip(),
                    f"{collection_name}.{item_id} missing display_name",
                )
                self.assertTrue(
                    isinstance(item.get("intent"), str) and item["intent"].strip(),
                    f"{collection_name}.{item_id} missing intent",
                )

    def test_xmp_alt_metadata_declares_xml_lang(self) -> None:
        xmp = GEN.render_xmp(self.catalog, "neutral-natural", "Accessible Name", "Accessible Group")
        root = ET.fromstring(xmp)
        xml_lang = "{http://www.w3.org/XML/1998/namespace}lang"
        for tag in ("Name", "ShortName", "SortName", "Group"):
            li = root.find(f".//{{{CRS}}}{tag}/{{{RDF}}}Alt/{{{RDF}}}li")
            self.assertIsNotNone(li, f"Missing rdf:Alt/rdf:li for {tag}")
            assert li is not None
            self.assertEqual(li.get(xml_lang), "x-default")

    def test_cli_discovery_and_dry_run_commands_are_accessible(self) -> None:
        for args, expected in (
            (["--list-styles"], "neutral-natural"),
            (["--list-modifiers"], "low-light-noise-controlled"),
            (["--schema-info"], "process_version"),
            (
                ["--style", "neutral-natural", "--name", "Synthetic Preset", "--dry-run"],
                "Synthetic Preset",
            ),
        ):
            stdout = io.StringIO()
            stderr = io.StringIO()
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                code = GEN.main(args)
            self.assertEqual(code, 0, f"CLI failed for {args}: {stderr.getvalue()}")
            self.assertIn(expected, stdout.getvalue())
            if args == ["--schema-info"]:
                parsed = json.loads(stdout.getvalue())
                self.assertIsInstance(parsed, dict)
            if "--dry-run" in args:
                ET.fromstring(stdout.getvalue())


if __name__ == "__main__":
    unittest.main()
