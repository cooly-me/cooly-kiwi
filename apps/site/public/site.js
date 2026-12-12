// The theme button and the copy buttons. The head's bootstrap has already put the saved theme
// on <html data-theme> before the first paint. The button steps from following the device to
// the other scheme, then to the device's scheme held fixed, then back to following the device,
// so its first press always changes the page. A fixed choice stays in localStorage; following
// the device removes it. The button's label names the current choice. Each copy button copies
// its `data-copy`; without a clipboard it asks the reader to select the text.
/* global document, localStorage, matchMedia, navigator, setTimeout */
(() => {
  const root = document.documentElement;

  const theme = document.querySelector("button.theme");
  if (theme) {
    const name = () => {
      const current = root.dataset.theme ?? "system";
      theme.setAttribute("aria-label", theme.dataset[current] ?? current);
    };
    name();
    theme.addEventListener("click", () => {
      const device = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
      const other = device === "dark" ? "light" : "dark";
      const order = ["system", other, device];
      const next = order[(order.indexOf(root.dataset.theme ?? "system") + 1) % order.length];
      if (next === "system") delete root.dataset.theme;
      else root.dataset.theme = next;
      try {
        if (next === "system") localStorage.removeItem("theme");
        else localStorage.setItem("theme", next);
      } catch {
        // Storage refused (a private window): the choice lasts for this page only.
      }
      name();
    });
  }

  for (const button of document.querySelectorAll("button.copy")) {
    const label = button.textContent;
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(button.dataset.copy ?? "");
        button.textContent = button.dataset.done ?? label;
      } catch {
        button.textContent = button.dataset.select ?? label;
      }
      setTimeout(() => {
        button.textContent = label;
      }, 2000);
    });
  }
})();
