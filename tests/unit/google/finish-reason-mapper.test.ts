import { resetConfig, setLogger } from "../../../src/_core/config/manager";
import { mapGoogleFinishReason } from "../../../src/google/utils";

describe("mapGoogleFinishReason", () => {
  it.each([
    ["STOP", "END"],
    ["MAX_TOKENS", "TOKEN_LIMIT"],
    ["CONTINUATION", "TOKEN_LIMIT"],
    [" continuation ", "TOKEN_LIMIT"],
    ["TOO_MANY_TOOL_CALLS", "COMPLETION_LIMIT"],
    ["SAFETY", "ERROR"],
    ["LANGUAGE", "ERROR"],
    ["MALFORMED_FUNCTION_CALL", "ERROR"],
    ["MALFORMED_RESPONSE", "ERROR"],
    ["MISSING_THOUGHT_SIGNATURE", "ERROR"],
    ["ESCALATION", "ERROR"],
    ["PUP_LIMITED_DISABLED", "ERROR"],
    ["CANCELLED", "CANCELLED"],
    ["FINISH_REASON_UNSPECIFIED", "END"],
  ])("maps '%s' to '%s'", (input, expected) => {
    expect(mapGoogleFinishReason(input)).toBe(expected);
  });

  it("returns the default for an unknown finish reason", () => {
    expect(mapGoogleFinishReason("SOMETHING_NEW", "END")).toBe("END");
  });

  it("returns the default for an empty finish reason", () => {
    expect(mapGoogleFinishReason("")).toBe("END");
    expect(mapGoogleFinishReason(undefined)).toBe("END");
  });

  describe("unknown finish reason warning", () => {
    let warn: jest.Mock;

    beforeEach(() => {
      warn = jest.fn();
      setLogger({ debug: jest.fn(), info: jest.fn(), warn, error: jest.fn() });
    });

    afterEach(() => resetConfig());

    it("warns only for finish reasons it does not know", () => {
      [
        "CONTINUATION",
        "MALFORMED_RESPONSE",
        "MISSING_THOUGHT_SIGNATURE",
        "ESCALATION",
        "PUP_LIMITED_DISABLED",
      ].forEach((finishReason) => mapGoogleFinishReason(finishReason));
      expect(warn).not.toHaveBeenCalled();

      expect(mapGoogleFinishReason("SOMETHING_NEW")).toBe("END");
      expect(warn).toHaveBeenCalledWith(
        "Unknown Google finish reason, mapping to default",
        expect.objectContaining({ finishReason: "SOMETHING_NEW" }),
      );
    });
  });
});
