import { describe, expect, it } from "vitest";
import { formatRemaining } from "./PayoutSettings";

describe("formatRemaining", () => {
  it("formats the countdown", () => {
    expect(formatRemaining(72 * 3600)).toBe("3d 0h 0m");
    expect(formatRemaining(3600 * 5 + 60 * 7)).toBe("5h 7m");
    expect(formatRemaining(59)).toBe("0m");
    expect(formatRemaining(0)).toBe("0m");
    expect(formatRemaining(-10)).toBe("0m");
  });
});
