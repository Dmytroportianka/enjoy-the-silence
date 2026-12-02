import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent / "src"))

from __PROJECT_ID_PY__ import greet


class GreetTest(unittest.TestCase):
    def test_greet_names_the_person(self):
        self.assertEqual(greet("world"), "hello, world")


if __name__ == "__main__":
    unittest.main()
