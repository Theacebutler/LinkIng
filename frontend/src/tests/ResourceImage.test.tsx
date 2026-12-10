// Tests for the thumbnail-caching frontend change: ResourceImage now renders
// a signed <img> URL directly (browser HTTP cache + lazy loading) instead of
// the old base64-in-localStorage pipeline, and falls back to a placeholder
// when there is no preview or the image fails to load.

import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import ResourceImage from "../components/ResourceImage";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const SIGNED_URL = "/api/resources/screenshots/42/image?exp=9999999999&sig=abc123";

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function render(imageUrl: string | null) {
  container ??= document.createElement("div");
  document.body.appendChild(container);
  root ??= createRoot(container);
  act(() => {
    root!.render(<ResourceImage imageUrl={imageUrl} />);
  });
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
});

describe("ResourceImage", () => {
  test("renders the signed URL as a lazy-loaded <img> at thumbnail size", () => {
    const el = render(SIGNED_URL);
    const img = el.querySelector("img");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe(SIGNED_URL);
    expect(img!.getAttribute("loading")).toBe("lazy");
    expect(img!.getAttribute("width")).toBe("600");
    // The browser, not JS, fetches/decodes it — no data: URI, no base64 payload.
    expect(img!.getAttribute("src")).not.toStartWith("data:");
  });

  test("shows the No preview placeholder when imageUrl is null", () => {
    const el = render(null);
    expect(el.querySelector("img")).toBeNull();
    expect(el.textContent).toContain("No preview");
  });

  test("falls back to No preview when the image fails to load, and recovers on a new URL", () => {
    const el = render(SIGNED_URL);
    const img = el.querySelector("img");
    expect(img).not.toBeNull();

    act(() => {
      img!.dispatchEvent(new window.Event("error"));
    });
    expect(el.querySelector("img")).toBeNull();
    expect(el.textContent).toContain("No preview");

    // A fresh URL (e.g. after the screenshot queue fills it in) replaces the placeholder.
    render(`${SIGNED_URL}&retry=1`);
    expect(el.querySelector("img")!.getAttribute("src")).toBe(`${SIGNED_URL}&retry=1`);
  });
});
