// A copy button on every command panel that names its text (`<pre data-copy="…">`). Without
// script or a clipboard the panels stay as they are: the text is there to select.
/* global document, navigator, setTimeout */
(() => {
  if (!navigator.clipboard) return;
  for (const pre of document.querySelectorAll("pre[data-copy]")) {
    const head = pre.parentElement?.querySelector(".panel-head");
    if (!head) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "copy";
    button.textContent = "Copy";
    button.setAttribute("aria-live", "polite");
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(pre.dataset.copy ?? "");
        button.textContent = "Copied";
      } catch {
        button.textContent = "Select to copy";
      }
      setTimeout(() => {
        button.textContent = "Copy";
      }, 2000);
    });
    head.append(button);
  }
})();
