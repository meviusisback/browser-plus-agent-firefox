/** Client-side clipboard copy with a textarea/execCommand fallback. */
export async function copyTextWithFallback(
  text,
  { navigatorImpl = globalThis.navigator, documentImpl = globalThis.document } = {},
) {
  try {
    if (navigatorImpl?.clipboard?.writeText) {
      await navigatorImpl.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back to execCommand below */
  }
  try {
    if (!documentImpl?.createElement) return false;
    const area = documentImpl.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    documentImpl.body?.appendChild(area);
    area.select();
    const ok = documentImpl.execCommand ? documentImpl.execCommand("copy") : false;
    area.remove?.();
    return Boolean(ok);
  } catch {
    return false;
  }
}
