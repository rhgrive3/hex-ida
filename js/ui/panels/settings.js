import { Sheet, el, button, list, groupRow, tapRow, reportAppearanceSave } from "../../ui.js";
import { t, lang } from "../../i18n.js";
import { plainInstructionStyleHint } from "../../viewer/architecture-presentation.js";
import { showWelcome } from "../../panels-base.js";

export function showSettings(app) {
  if (globalThis.window?.__app === app && globalThis.window?.__hexUi?.router) {
    window.__hexUi.router.navigate('/settings');
    return;
  }
  const sheet = new Sheet(t("settings.title"));

  const render = () => {
    sheet.setTitle(t("settings.title"));
    const ul = list();

    const styleHint = plainInstructionStyleHint(app.store.get("architecture") || app.store.get("capability")?.architecture);
    ul.append(groupRow(t("settings.group.explain")));
    ul.append(tapRow(t("settings.explainOn"), {
      sub: app.prefs.explain && styleHint ? styleHint : t("settings.explainOnSub"),
      right: app.prefs.explain ? "✓" : "",
      onTap: () => { reportAppearanceSave(app.setExplain(!app.prefs.explain)); render(); },
    }));
    if (app.prefs.explain && !styleHint) {
      for (const [key, label, sub] of [
        ["ja", t("settings.note.ja"), t("settings.note.jaSub")],
        ["pseudo", t("settings.note.pseudo"), t("settings.note.pseudoSub")],
        ["both", t("settings.note.both"), t("settings.note.bothSub")],
      ]) {
        ul.append(tapRow(label, {
          indent: true, sub,
          right: (app.prefs.noteStyle || "ja") === key ? "✓" : "",
          onTap: () => { reportAppearanceSave(app.setNoteStyle(key)); render(); },
        }));
      }
    }

    ul.append(groupRow(t("settings.group.appearance")));
    for (const [key, label] of [
      ["system", t("settings.theme.system")],
      ["light", t("settings.theme.light")],
      ["dark", t("settings.theme.dark")],
    ]) {
      ul.append(tapRow(label, {
        right: app.store.get("theme") === key ? "✓" : "",
        onTap: () => { reportAppearanceSave(app.setTheme(key)); render(); },
      }));
    }
    const sizes = [["s", t("settings.size.s")], ["m", t("settings.size.m")],
                   ["l", t("settings.size.l")], ["xl", t("settings.size.xl")]];
    const sizeRow = el("li");
    sizeRow.append(el("span", "k", t("settings.textSize")));
    const sizeChips = el("div", "chips inline");
    for (const [key, label] of sizes) {
      const c = button(label, "chip", () => { reportAppearanceSave(app.setTextSize(key)); render(); });
      c.setAttribute("aria-pressed", String((app.prefs.textSize || "m") === key));
      sizeChips.append(c);
    }
    sizeRow.append(sizeChips);
    ul.append(sizeRow);

    ul.append(groupRow(t("settings.group.hex")));
    ul.append(tapRow(t("settings.hexSpaced"), {
      sub: "F6 57 BD A9",
      right: app.store.get("hexJoined") ? "" : "✓",
      onTap: () => { reportAppearanceSave(app.setHexJoined(false)); render(); },
    }));
    ul.append(tapRow(t("settings.hexJoined"), {
      sub: "F657BDA9",
      right: app.store.get("hexJoined") ? "✓" : "",
      onTap: () => { reportAppearanceSave(app.setHexJoined(true)); render(); },
    }));

    ul.append(groupRow(t("settings.group.lang")));
    for (const [key, label] of [["ja", t("settings.lang.ja")], ["en", t("settings.lang.en")]]) {
      ul.append(tapRow(label, {
        right: lang() === key ? "✓" : "",
        onTap: () => { reportAppearanceSave(app.setLanguage(key)); render(); },
      }));
    }

    ul.append(groupRow(t("settings.group.about")));
    const li = el("li");
    li.append(el("span", "sub", t("settings.about", { version: app.capstoneVersion || "5" })));
    ul.append(li);
    ul.append(tapRow(t("settings.resetGuide"), {
      onTap: () => { sheet.close(); showWelcome(app, true); },
    }));

    sheet.body.replaceChildren(ul);
  };

  render();
  return sheet;
}
