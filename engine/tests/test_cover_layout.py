"""封面排版回归，重点验证可见文字与人脸安全区。"""
import unittest

from PIL import Image

from studio.cover.renderer import _window, render
from studio.cover.selector import Source
from studio.cover.typography import _width, emphasis, layout


class CoverLayoutTest(unittest.TestCase):
    def test_title_fits_without_losing_content(self):
        cases = [
            ("智能体开始自我进化", "自我进化"),
            ("3D建模只要1.2MB？", ""),
            ("AI让开发效率升高了80%吗？", "80%"),
            ("连续中文标题" * 4, "连续中文标题" * 4),
            ("X" * 24, ""),
            ("如何" * 40, ""),
            ("AI", "AI"),
        ]
        for title, highlight in cases:
            for w, h in [(778, 700), (918, 312)]:
                with self.subTest(title=title, w=w):
                    rows, _, height = layout(title, highlight, w, h)
                    self.assertLessEqual(max(map(_width, rows)), w)
                    self.assertLessEqual(height, h)
                    self.assertEqual("".join(run.text for row in rows for run in row), title)
                    self.assertTrue(any(run.marked for row in rows for run in row))

    def test_emphasis_scale_and_line_breaks(self):
        self.assertEqual(emphasis("3D建模只要1.2MB", ""), "1.2MB")
        self.assertEqual(emphasis("3D建模只要1.2MB", "建模"), "建模")
        rows, _, _ = layout("1.2MB 3D建模引擎", "", 842, 745)
        self.assertEqual(len(rows), 2)
        self.assertGreater(rows[0][0].font.size, rows[1][0].font.size)
        self.assertEqual(rows[1][0].text, "3D建模引擎")
        metric, _, _ = layout("下载只要1.2MB", "1.2MB", 900, 600, metric=True)
        self.assertGreater(metric[0][1].font.size, metric[0][0].font.size)

    def test_automatic_framing_avoids_copy_and_honors_focal_point(self):
        photo = Image.new("RGB", (1600, 900))
        for box in [(0, 0, .3, .7), (.7, .4, 1, 1), (.2, .1, .6, .9)]:
            src = Source("portrait", photo, [box], "")
            for size, safe in [((1200, 1080), (380, 108, 710, 800)), ((1080, 932), (97, 112, 886, 495))]:
                x, y, w, h = _window(src, size, None, safe)
                self.assertGreaterEqual(x + box[0] * w, safe[0] - 1)
                self.assertGreaterEqual(y + box[1] * h, safe[1] - 1)
                self.assertLessEqual(x + box[2] * w, safe[0] + safe[2] + 1)
                self.assertLessEqual(y + box[3] * h, safe[1] + safe[3] + 1)
                self.assertGreater(_window(src, size, (0., .5), safe)[0], _window(src, size, (1., .5), safe)[0])

    def test_accent_and_very_narrow_product_source(self):
        src = Source("upload", Image.new("RGB", (1, 1920)), [], "")
        for accent in [(217, 255, 63), (56, 189, 248), (255, 159, 28)]:
            image = render((1080, 1260), "product", src, "测试高亮文字", "工具实测", "高亮", accent, None)
            self.assertIn(accent, image.crop((81, 95, 998, 530)).get_flattened_data())
