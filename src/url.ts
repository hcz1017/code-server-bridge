export function normalizeBasePath(input: string | undefined): string {
  if (!input) {
    return "";
  }
  let value = input.trim();
  if (!value || value === "/") {
    return "";
  }
  if (!value.startsWith("/")) {
    value = "/" + value;
  }
  return value.replace(/\/+$/, "");
}

export function parseBaseUrl(raw: string): URL {
  let value = raw.trim();
  if (!/^https?:\/\//i.test(value)) {
    value = "https://" + value;
  }
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported.");
  }
  return url;
}
