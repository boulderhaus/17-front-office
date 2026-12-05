(() => {
  // The Call Otto iPhone app passes the keyboard's height in (window.__ottoKb) and asks the page to keep the box being
  // typed in above the keyboard (window.__ottoReveal), once for every keyboard change. Those asks came in while the
  // page was still scrolling from the last one, each measured mid-scroll, and the scrolls added up: the Email box ended
  // half under the top edge (walk 12-03). Here they wait for the keyboard to settle, then scroll once, only if needed.
  let keyboard = 0;
  let timer = 0;
  const reveal = () => {
    const box = document.activeElement;
    if (!keyboard || !box || box === document.body || !box.getBoundingClientRect) return;
    const rect = box.getBoundingClientRect();
    const room = window.innerHeight - keyboard;
    if (rect.top >= 16 && rect.bottom <= room - 16) return;
    window.scrollBy({ top: rect.top - Math.max(16, (room - rect.height) / 2), behavior: "smooth" });
  };
  const settle = () => {
    clearTimeout(timer);
    timer = setTimeout(reveal, 350);
  };
  try {
    // The app's own check reads no keyboard and stands down; its asks come here instead.
    Object.defineProperty(window, "__ottoKb", { configurable: true, get: () => 0, set: (value) => { keyboard = Number(value) || 0; if (keyboard) settle(); } });
    Object.defineProperty(window, "__ottoReveal", { configurable: true, get: () => settle, set: () => undefined });
  } catch {
    return;
  }
  document.addEventListener("focusin", () => { if (keyboard) settle(); }, true);
})();

(() => {
  // Show/Hide on every password field (here, not inline, to keep the strict CSP). Hidden again on submit.
  document.querySelectorAll(".publicform .pwfield input").forEach((input) => {
    if (!input.id) return;
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "pwtoggle";
    toggle.setAttribute("aria-controls", input.id);
    const word = document.createTextNode("Show");
    // The hidden words name the field, so "New password" and "Type it again" don't both read "Show password".
    const label = (input.labels?.[0]?.textContent ?? "").trim().toLowerCase();
    const rest = document.createElement("span");
    rest.className = "vh";
    rest.textContent = ` ${!label || label === "password" ? "password" : label.includes("password") ? label : `password (${label})`}`;
    toggle.append(word, rest);
    const set = (shown) => {
      input.type = shown ? "text" : "password";
      word.textContent = shown ? "Hide" : "Show";
    };
    toggle.addEventListener("click", () => set(input.type === "password"));
    input.form?.addEventListener("submit", () => set(false));
    input.after(toggle);
  });

  // One tap sends a form once: the button says "Sending…" and later taps do nothing while it's on its way.
  // Ready again only after Back. No timer: a slow sign-up or booking must never let a second tap charge or book twice.
  const labels = new WeakMap();
  const ready = (formElement) => {
    delete formElement.dataset.busy;
    formElement.querySelectorAll('[aria-busy="true"]').forEach((button) => {
      button.removeAttribute("aria-busy");
      if (labels.has(button)) button.replaceChildren(...labels.get(button));
    });
  };
  document.querySelectorAll("form.publicform, .publicform form").forEach((formElement) => {
    formElement.addEventListener("submit", (event) => {
      if (formElement.dataset.busy) {
        event.preventDefault();
        return;
      }
      const button = event.submitter ?? formElement.querySelector('button:not([type="button"])');
      if (!button) return;
      formElement.dataset.busy = "1";
      // Not disabled: a disabled submitter drops its name and value (the booking time) from the post.
      button.setAttribute("aria-busy", "true");
      labels.set(button, [...button.childNodes]);
      button.replaceChildren("Sending…");
    });
  });
  window.addEventListener("pageshow", () => document.querySelectorAll("form[data-busy]").forEach(ready));

  // "Continue with email" opens its box: the cursor goes straight to the email field.
  document.querySelectorAll("details.emailpath").forEach((details) => {
    details.addEventListener("toggle", () => {
      if (details.open) details.querySelector('input[type="email"]')?.focus();
    });
  });

  // Signup: send the browser's timezone so the shop's hours start out right.
  const timezone = document.querySelector('.publicform input[name="timezone"]');
  if (timezone && !timezone.value) {
    try { timezone.value = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch { /* the server falls back to the state's zone */ }
  }
  // A US mobile reads as (941) 555-0123 while it's typed. Only when typing at the end, so the caret never jumps;
  // a number with another country code is left as typed. The server checks the number either way.
  document.querySelectorAll("input[data-phone-mask]").forEach((input) => {
    input.addEventListener("input", () => {
      const raw = input.value;
      if (input.selectionStart !== raw.length || /^\s*\+(?!1)/.test(raw)) return;
      const digits = raw.replace(/\D/g, "").replace(/^1(?=\d)/, "").slice(0, 10);
      input.value = digits.length > 6 ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : digits.length > 3 ? `(${digits.slice(0, 3)}) ${digits.slice(3)}` : digits;
    });
  });

  // Return in a box that isn't the last one (Shop name) goes on to the next box; only the last one sends the form
  // (walk 12-03: Return in Shop name sent it and showed "Add your mobile number" before a digit was typed).
  document.querySelectorAll("input[data-enter-next]").forEach((input) => {
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      const next = document.getElementById(input.getAttribute("data-enter-next") ?? "");
      if (!next) return;
      event.preventDefault();
      next.focus();
    });
  });

  // A field's error is about what was typed before. Once the field is edited the red line under it goes, so a
  // fixed email never keeps "Enter an email like..." until the next send (walk 11-30). The server checks again.
  document.querySelectorAll('.publicform input[aria-invalid="true"]').forEach((input) => {
    input.addEventListener("input", () => {
      if (input.getAttribute("aria-invalid") !== "true") return;
      input.removeAttribute("aria-invalid");
      const kept = [];
      (input.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean).forEach((id) => {
        const note = document.getElementById(id);
        if (note && note.className.split(" ").includes("fielderror")) note.remove();
        else kept.push(id);
      });
      if (kept.length) input.setAttribute("aria-describedby", kept.join(" "));
      else input.removeAttribute("aria-describedby");
    });
  });

  const form = document.querySelector(".publicform");
  const steps = form?.querySelectorAll("fieldset");
  if (!form || !steps || steps.length < 2) return;

  form.classList.add("is-enhanced");
  const progress = document.createElement("div");
  progress.className = "wizard-progress";
  progress.innerHTML = "<span></span><i><b></b></i>";
  form.before(progress);

  const show = (index) => {
    steps.forEach((step, stepIndex) => step.classList.toggle("active", stepIndex === index));
    progress.querySelector("span").textContent = `Step ${index + 1} of ${steps.length}`;
    progress.style.setProperty("--progress", `${((index + 1) / steps.length) * 100}%`);
    if (index > 0) form.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  steps.forEach((step, index) => {
    const actions = document.createElement("div");
    actions.className = "wizard-actions";

    if (index > 0) {
      const back = document.createElement("button");
      back.type = "button";
      back.className = "wizard-back";
      back.textContent = "Back";
      back.addEventListener("click", () => show(index - 1));
      actions.append(back);
    } else {
      actions.append(document.createElement("span"));
    }

    if (index < steps.length - 1) {
      const next = document.createElement("button");
      next.type = "button";
      next.textContent = "Continue";
      next.addEventListener("click", () => {
        const fields = [...step.querySelectorAll("input, select, textarea")];
        const invalid = fields.find((field) => !field.checkValidity());
        if (invalid) {
          invalid.reportValidity();
          return;
        }
        show(index + 1);
      });
      actions.append(next);
    } else {
      const submit = step.querySelector('button[type="submit"], button:not([type])');
      if (submit) actions.append(submit);
    }

    step.append(actions);
  });

  show(0);

})();

(() => {
  // Global Privacy Control set only in the page (no Sec-GPC header): the sign-up form says so, so the server stores
  // nothing for Meta ad measurement (src/http/meta-conversions.ts). On every render, error pages included.
  if (typeof navigator === "undefined" || navigator.globalPrivacyControl !== true) return;
  for (const form of document.querySelectorAll('form[action="/signup"]')) {
    if (form.querySelector('input[name="gpc"]')) continue;
    const flag = document.createElement("input");
    flag.type = "hidden";
    flag.name = "gpc";
    flag.value = "1";
    form.appendChild(flag);
  }
})();
