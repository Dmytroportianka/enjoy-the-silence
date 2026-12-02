import { expect, test } from "bun:test";
import { greet } from "./index";

test("greet names the person", () => {
  expect(greet("world")).toBe("hello, world");
});
