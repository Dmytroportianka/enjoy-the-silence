import { expect, test } from "bun:test";
import { greet } from "./appLogic";

test("greet names the person", () => {
  expect(greet("world")).toBe("hello, world");
});
