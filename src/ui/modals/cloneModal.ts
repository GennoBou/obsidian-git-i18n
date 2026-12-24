import { t } from "../../i18n";
import { Modal, normalizePath, type App } from "obsidian";

export interface CloneOptions {
    url: string;
    dir: string;
    depth?: number;
    deleteConfig: boolean;
}

function destination(value: string): string {
    const path = value.trim().replace(/\\/g, "/");
    if (!path || /^[A-Za-z]:/.test(path) || path.split("/").includes("..")) {
        return "";
    }
    if (path.startsWith("/") && path !== "/") return "";
    const parts = path.split("/").filter((part) => part && part !== ".");
    return parts.length ? normalizePath(parts.join("/")) : ".";
}

export class CloneModal extends Modal {
    private resolve?: (options?: CloneOptions) => void;

    constructor(
        app: App,
        private readonly offerVaultRoot: boolean
    ) {
        super(app);
    }

    openAndGetResult(): Promise<CloneOptions | undefined> {
        return new Promise((resolve) => {
            this.resolve = resolve;
            this.open();
        });
    }

    onOpen() {
        this.titleEl.setText(t("Clone repository"));
        const form = this.contentEl.createEl("form", { cls: "git-clone-form" });
        const field = (name: string, placeholder: string) => {
            const label = form.createEl("label", { text: name });
            return label.createEl("input", { type: "text", placeholder });
        };
        const checkbox = (parent: HTMLElement, text: string) => {
            const label = parent.createEl("label");
            const input = label.createEl("input", { type: "checkbox" });
            label.createEl("span", { text });
            return input;
        };

        const url = field(
            t("Remote URL"),
            "https://github.com/owner/repo.git"
        );
        const folder = field(
            t("Destination folder"),
            t("e.g. Projects/Notes")
        );
        form.createDiv({
            cls: "setting-item-description",
            text: t("Choose an empty or new folder inside the vault."),
        });
        const root = this.offerVaultRoot
            ? checkbox(form, t("Clone into the vault root"))
            : undefined;
        const depth = field(t("Clone depth"), t("Leave blank for full history"));
        depth.inputMode = "numeric";

        const configDir = this.app.vault.configDir;
        const safety = form.createDiv();
        const question = safety.createEl("label", {
            text: t(
                "Does the remote repository contain {configDir} at its root?",
                { configDir }
            ),
        });
        const answer = question.createEl("select");
        for (const value of ["", "No", "Yes"]) {
            answer.createEl("option", {
                text: value ? t(value) : t("Choose an answer"),
            }).value = value;
        }
        const warning = safety.createDiv({ cls: "mod-warning" });
        const consent = checkbox(
            warning,
            t(
                "Delete my local {configDir} folder, including all settings and plugins, before cloning.",
                { configDir }
            )
        );
        const error = form.createDiv({
            cls: "mod-warning",
            attr: { role: "alert" },
        });
        const buttons = form.createDiv({ cls: "modal-button-container" });
        buttons
            .createEl("button", { text: t("Cancel"), type: "button" })
            .addEventListener("click", () => this.close());
        const submit = buttons.createEl("button", { type: "submit" });

        const validate = (): CloneOptions | undefined => {
            folder.disabled = !!root?.checked;
            const dir = root?.checked ? "." : destination(folder.value);
            safety.hidden = dir !== ".";
            if (safety.hidden) answer.value = "";
            const deleteConfig = dir === "." && answer.value === "Yes";
            warning.hidden = !deleteConfig;
            if (!deleteConfig) consent.checked = false;
            submit.className = deleteConfig ? "mod-warning" : "mod-cta";
            submit.setText(
                deleteConfig ? t("Delete settings and clone") : t("Clone")
            );

            const rawDepth = depth.value.trim();
            const count = rawDepth ? Number(rawDepth) : undefined;
            let message = "";
            if (!dir && folder.value.trim()) {
                message = t("Enter a vault-relative folder without '..'.");
            } else if (
                count !== undefined &&
                (!/^\d+$/.test(rawDepth) ||
                    !Number.isSafeInteger(count) ||
                    count < 1)
            ) {
                message = t("Clone depth must be a positive whole number.");
            }
            error.setText(message);
            submit.disabled =
                !!message ||
                !url.value.trim() ||
                !dir ||
                (dir === "." && !answer.value) ||
                (deleteConfig && !consent.checked);
            if (submit.disabled) return;
            return { url: url.value.trim(), dir, depth: count, deleteConfig };
        };
        form.addEventListener("input", validate);
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            const options = validate();
            if (!options) return;
            this.resolve?.(options);
            this.close();
        });
        validate();
        url.focus();
    }

    onClose() {
        this.resolve?.();
        this.resolve = undefined;
        this.contentEl.empty();
    }
}
