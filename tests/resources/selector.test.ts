import { describe, expect, it } from "@jest/globals";
import { formatSelector, parseSelector } from "../../src/resources/selector.js";

const step = (name: string, rel: string | null = null) => ({ rel, name });

describe("parseSelector", () => {
    it.each([
        ["/", [], null],
        ["/etc/app.ini", [step("etc"), step("app.ini")], null],
        ["/f::HAS_INI", [step("f")], "HAS_INI"],
        [
            "/f::HAS_INI/ini/server",
            [step("f"), step("ini", "HAS_INI"), step("server")],
            null,
        ],
        ["/::REL/x", [step("x", "REL")], null],
        // A resource attached to an item of another resource
        ["/f::A/x::B/y", [step("f"), step("x", "A"), step("y", "B")], null],
        // Not a separator: names have spaces, backslashes and any script
        ["/a b\\c/日本語", [step("a b\\c"), step("日本語")], null],
        ["/%E6%97%A5", [step("日")], null],
        ["/File%3A%3ATemp.3pm.gz", [step("File::Temp.3pm.gz")], null],
        ["/c:", [step("c:")], null],
        ["/f::A/video%2Fmpeg", [step("f"), step("video/mpeg", "A")], null],
        // What is inside a file may have an empty name
        ["/f::A/", [step("f"), step("", "A")], null],
        ["/f::A//x", [step("f"), step("", "A"), step("x")], null],
    ])("parses %s", (text, steps, collection) => {
        expect(parseSelector(text)).toEqual({ steps, collection });
    });

    it.each([
        "",
        "etc/hosts",
        "\\Windows",
        "::HAS_INI/x",
        "/a//b",
        "/a/",
        "/100%",
        "/%zz",
        "/%ff",
        "/f::",
        "/f::A::B",
        "/f:::A",
        "/man3/File::Temp.3pm.gz",
        "/f::A|B/x",
        "/f::A`/x",
        "/f::A]->() DELETE n//x",
        "/" + "a".repeat(10_000),
    ])("rejects %s", (text) => {
        expect(() => parseSelector(text)).toThrow("Invalid selector");
    });
});

describe("formatSelector", () => {
    it("escapes only what would be read as a separator", () => {
        const selector = {
            steps: [
                step("Program Files"),
                step("100%"),
                step("http://x/", "HAS_CHILD"),
                step(""),
                step("a::b\\ç"),
            ],
            collection: "REL",
        };
        const text = formatSelector(selector);
        expect(text).toBe(
            "/Program Files/100%25::HAS_CHILD/http%3A%2F%2Fx%2F//a%3A%3Ab\\ç::REL",
        );
        expect(parseSelector(text)).toEqual(selector);
    });

    it.each(["/", "/::REL", "/::REL/x", "/a::REL/x/y"])("keeps %s", (text) => {
        expect(formatSelector(parseSelector(text))).toBe(text);
    });
});
