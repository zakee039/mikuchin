"""Ensure the native Android navigation exposes the web gallery tab."""
import unittest
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]

class AndroidGalleryNavigationTests(unittest.TestCase):
    def test_native_shell_has_image_and_gallery_navigation(self):
        js = (ROOT / "frontend/android/app/src/main/assets/android-shell.js").read_text("utf-8")
        html = (ROOT / "frontend/web/index.html").read_text("utf-8")
        # The Android drawer mirrors the visible Web tabs, including tabs enabled after /health.
        self.assertIn('document.querySelectorAll(".st-header .st-tab[data-tab]")', js)
        self.assertIn('b.dataset.tab !== "chat" && !b.hidden', js)
        self.assertIn('new MutationObserver(updateTopBarAndNav)', js)
        for tab, icon in (("images", "i-image"), ("gallery", "i-layers")):
            self.assertRegex(html, rf'<button [^>]*id="tab-btn-{tab}"[^>]*aria-controls="view-{tab}"[^>]*data-tab="{tab}"[^>]*>\s*<svg [^>]*><use href="web/sprite.svg#{icon}"')
        self.assertIn('btn.dataset.targetTab = source.dataset.tab', js)
        self.assertIn('icon.cloneNode(true)', js)
        self.assertIn('showTab(source.dataset.tab)', js)
        self.assertIn('updateTopBarAndNav()', js)

    def test_android_drawer_tracks_visible_tab_count_and_wraps_on_narrow_screens(self):
        css=(ROOT / "frontend/android/app/src/main/assets/android-shell.css").read_text("utf-8")
        js = (ROOT / "frontend/android/app/src/main/assets/android-shell.js").read_text("utf-8")
        self.assertIn('nav.style.setProperty("--mk-nav-count", String(Math.max(1, sources.length)))', js)
        self.assertRegex(css, r'#mk-android-drawer-nav\s*\{[^}]*grid-template-columns:\s*repeat\(var\(--mk-nav-count,\s*7\),')
        self.assertRegex(css, r'@media\s*\(max-width:\s*350px\)\s*\{\s*#mk-android-drawer-nav\s*\{[^}]*repeat\(4,')
        html=(ROOT / "frontend/web/index.html").read_text("utf-8")
        self.assertIn('id="view-gallery"', html)
        self.assertIn('id="tab-btn-gallery"', html)
        self.assertIn('web/gallery.js', html)

if __name__=="__main__":
    unittest.main()
