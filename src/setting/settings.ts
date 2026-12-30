import { t, tDom } from "src/i18n";
import type {
    App,
    RGB,
    SettingDefinition,
    SettingDefinitionItem,
} from "obsidian";
import {
    moment,
    Notice,
    Platform,
    PluginSettingTab,
    SecretComponent,
    Setting,
    SettingPage,
} from "obsidian";
import {
    DATE_TIME_FORMAT_SECONDS,
    DEFAULT_SETTINGS,
    GIT_LINE_AUTHORING_MOVEMENT_DETECTION_MINIMAL_LENGTH,
    HISTORY_VIEW_CONFIG,
} from "src/constants";
import { IsomorphicGit } from "src/gitManager/isomorphicGit";
import { SimpleGit } from "src/gitManager/simpleGit";
import { previewColor } from "src/editor/lineAuthor/lineAuthorProvider";
import type {
    LineAuthorDateTimeFormatOptions,
    LineAuthorDisplay,
    LineAuthorFollowMovement,
    LineAuthorSettings,
    LineAuthorTimezoneOption,
} from "src/editor/lineAuthor/model";
import type ObsidianGit from "src/main";
import type { ObsidianGitSettings } from "src/types";
import type HistoryView from "src/ui/history/historyView";
import { convertToRgb, rgbToString } from "src/utils";

const FORMAT_STRING_REFERENCE_URL =
    "https://momentjs.com/docs/#/parsing/string-format/";
const LINE_AUTHOR_FEATURE_WIKI_LINK =
    "https://publish.obsidian.md/git-doc/Line+Authoring";
const INVERTED_CONTROLS: Partial<Record<string, keyof ObsidianGitSettings>> = {
    showInformationalNotifications: "disablePopups",
    showNoChangesNotifications: "disablePopupsForNoChanges",
};
const AUTOMATIC_RELOADS: Record<string, ("commit" | "push" | "pull")[]> = {
    differentIntervalCommitAndPush: ["commit", "push"],
    autoBackupAfterFileChange: ["commit"],
    setLastSaveToLastCommit: ["commit"],
    autoSaveInterval: ["commit"],
    autoPushInterval: ["push"],
    autoPullInterval: ["pull"],
};
const validateInteger = (value: number): string | undefined =>
    Number.isInteger(value) ? undefined : t("Enter a whole number.");

export class ObsidianGitSettingsTab extends PluginSettingTab {
    lineAuthorColorSettings: Map<"oldest" | "newest", Setting> = new Map();
    private lineAuthorRefreshTimer?: number;
    constructor(
        app: App,
        private plugin: ObsidianGit
    ) {
        super(app, plugin);
    }

    icon = "git-pull-request";

    private get settings() {
        return this.plugin.settings;
    }

    private toggle(
        name: string,
        key: string,
        desc?: string
    ): SettingDefinition {
        return { name, desc, control: { type: "toggle", key } };
    }

    private dropdown(
        name: string,
        key: string,
        options: Record<string, string>,
        desc?: string
    ): SettingDefinition {
        return { name, desc, control: { type: "dropdown", key, options } };
    }

    private get commitOrSync(): string {
        return this.settings.differentIntervalCommitAndPush
            ? t("commit")
            : t("commit-and-sync");
    }

    private renderRepositoryAuthor(
        setting: Setting,
        key: "user.name" | "user.email"
    ): void {
        setting.addText((text) => {
            const manager = this.plugin.gitManager;
            let edited = false;
            void (async () => {
                const local = await manager.getConfig(key, "local");
                if (!edited) text.setValue(local ?? "");
                if (manager instanceof SimpleGit) {
                    const global = await manager.getConfig(key, "global");
                    if (global)
                        text.setPlaceholder(
                            t("Global: {value}", { value: global })
                        );
                }
            })().catch((error) => this.plugin.displayError(error));

            text.onChange(async (value) => {
                edited = true;
                await this.plugin.gitActions.setGitConfig(
                    key,
                    value || undefined
                );
            });
        });
    }

    private resolveControl(key: string) {
        const invertedKey = INVERTED_CONTROLS[key];
        const storedKey = invertedKey ?? key;
        const isHunk = storedKey.startsWith("hunks.");
        return {
            storedKey,
            inverted: invertedKey !== undefined,
            target: (isHunk
                ? this.settings.hunks
                : this.settings) as unknown as Record<string, unknown>,
            field: isHunk ? storedKey.slice("hunks.".length) : storedKey,
        };
    }

    getControlValue(key: string): unknown {
        const { target, field, inverted } = this.resolveControl(key);
        const value = target[field];
        return inverted ? !value : value;
    }

    async setControlValue(key: string, value: unknown): Promise<void> {
        const { storedKey, target, field, inverted } = this.resolveControl(key);
        if (storedKey === "basePath") {
            const path = value as string;
            await this.plugin.changeBasePath(path);
            return;
        }
        if (inverted) value = !value;
        if (storedKey === "autoCommitMessage" && value === "") {
            value = DEFAULT_SETTINGS[storedKey];
        }
        target[field] = value;
        await this.plugin.saveSettings();

        if (storedKey === "importShellEnvironment") {
            await this.plugin.reloadGitManager();
        }

        const automaticTypes = AUTOMATIC_RELOADS[storedKey];
        if (automaticTypes) {
            this.plugin.automaticsManager.reload(...automaticTypes);
        }
        if (storedKey === "differentIntervalCommitAndPush") this.update();
        if (storedKey.startsWith("hunks.")) {
            this.plugin.editorIntegration.refreshSignsSettings();
        } else if (storedKey === "conflictResolutionMode") {
            this.plugin.editorIntegration.refreshConflictSettings();
        } else if (
            storedKey === "authorInHistoryView" ||
            storedKey === "dateInHistoryView" ||
            storedKey === "commitDateFormat"
        ) {
            for (const leaf of this.app.workspace.getLeavesOfType(
                HISTORY_VIEW_CONFIG.type
            )) {
                if (!(leaf.isDeferred ?? false)) {
                    await (leaf.view as HistoryView).reload();
                }
            }
        } else if (storedKey === "limitToVault") {
            await this.plugin.refresh();
        } else if (storedKey === "refreshSourceControlTimer") {
            this.plugin.setRefreshDebouncer();
        }
        // Obsidian refreshes predicates for controls after the write.
    }

    getSettingDefinitions(): SettingDefinitionItem[] {
        const ready = () => this.plugin.gitReady;
        const desktop = () => this.plugin.gitManager instanceof SimpleGit;
        const mobile = () => this.plugin.gitManager instanceof IsomorphicGit;
        const automatic = this.commitOrSync;
        const automaticLabel = this.settings.differentIntervalCommitAndPush
            ? t("Commit")
            : t("Commit and sync");
        return [
            {
                name: t("Git is not ready"),
                desc: t(
                    "When the repository is ready, automatic routines, commit, sync, and editor settings become available. Check the repository paths and Git configuration under Advanced."
                ),
                visible: () => !this.plugin.gitReady,
                status: "warning",
            },
            {
                type: "page",
                name: t("Automatic"),
                desc: t("Scheduled commit, pull, and push routines."),
                visible: ready,
                items: [
                    this.toggle(
                        t("Use separate commit and push intervals"),
                        "differentIntervalCommitAndPush",
                        t(
                            "Enable to use one interval for commits and another for pushes."
                        )
                    ),
                    {
                        name: t("Auto {action} interval (minutes)", {
                            action: automatic,
                        }),
                        desc: t(
                            "{action} changes every X minutes. Set to 0 to disable.",
                            { action: automaticLabel }
                        ),
                        control: {
                            type: "number",
                            key: "autoSaveInterval",
                            min: 0,
                            step: 1,
                            validate: validateInteger,
                        },
                    },
                    {
                        name: t("Auto {action} after stopping file edits", {
                            action: automatic,
                        }),
                        desc: t(
                            "Requires the {action} interval not to be 0. Waits for file edits to stop before the next auto {action}.",
                            { action: automatic }
                        ),
                        control: {
                            type: "toggle",
                            key: "autoBackupAfterFileChange",
                            disabled: () =>
                                this.settings.setLastSaveToLastCommit,
                        },
                    },
                    {
                        name: t(
                            "Start the automatic {action} timer from the latest commit",
                            { action: automatic }
                        ),
                        desc: t(
                            "Sets the last auto {action} timestamp to the latest commit timestamp, reducing the frequency after manual commits.",
                            { action: automatic }
                        ),
                        control: {
                            type: "toggle",
                            key: "setLastSaveToLastCommit",
                            disabled: () =>
                                this.settings.autoBackupAfterFileChange,
                        },
                    },
                    {
                        name: t("Auto push interval (minutes)"),
                        desc: t(
                            "Push commits every X minutes. Set to 0 to disable."
                        ),
                        control: {
                            type: "number",
                            key: "autoPushInterval",
                            min: 0,
                            step: 1,
                            validate: validateInteger,
                            disabled: () =>
                                !this.settings.differentIntervalCommitAndPush,
                        },
                    },
                    {
                        name: t("Auto pull interval (minutes)"),
                        desc: t(
                            "Pull changes every X minutes. Set to 0 to disable."
                        ),
                        control: {
                            type: "number",
                            key: "autoPullInterval",
                            min: 0,
                            step: 1,
                            validate: validateInteger,
                        },
                    },
                    {
                        name: t("Auto {action} glob mode", {
                            action: automatic,
                        }),
                        desc: t(
                            "Exclude leaves matching files unstaged. Include stages only matching files; an empty include list commits staged files only. Configured globs override the vault limit for auto staging."
                        ),
                        control: {
                            type: "dropdown",
                            key: "autoCommitGlobMode",
                            options: {
                                exclude: t("Exclude matches"),
                                include: t("Include matches"),
                            },
                        },
                    },
                    {
                        name: t("Globs for auto {action}", {
                            action: automatic,
                        }),
                        desc: t(
                            "One repository-relative Git glob per line, with / as the separator. For example, scripts/** matches a folder and **/*.tmp matches files anywhere. An empty include list stages no unstaged files."
                        ),
                        control: {
                            type: "textarea",
                            key: "autoCommitGlobs",
                            placeholder: "scripts/**\n**/*.tmp",
                        },
                    },
                    this.toggle(
                        t("Specify custom commit message on auto {action}", {
                            action: automatic,
                        }),
                        "customMessageOnAutoBackup",
                        t("Shows a prompt to specify your message.")
                    ),
                    {
                        name: t("Commit message on auto {action}", {
                            action: automatic,
                        }),
                        desc: t(
                            "Placeholders: {{date}}, {{hostname}}, {{numFiles}}, and {{files}}."
                        ),
                        control: {
                            type: "textarea",
                            key: "autoCommitMessage",
                            defaultValue: DEFAULT_SETTINGS.autoCommitMessage,
                            disabled: () =>
                                this.settings.customMessageOnAutoBackup,
                        },
                    },
                ],
            },
            {
                type: "page",
                name: t("Commit"),
                desc: t("Commit messages and placeholders."),
                visible: ready,
                items: [
                    this.toggle(
                        t("Stage all changes when nothing is staged"),
                        "autoStageOnEmptyIndex",
                        t(
                            "When using Commit with nothing staged, stage and commit all changes. Commit all changes and Commit-and-sync are unaffected."
                        )
                    ),
                    {
                        name: t("Commit message on manual commit"),
                        desc: t(
                            "Placeholders: {{date}}, {{hostname}}, {{numFiles}}, and {{files}}. Leave empty to require manual input."
                        ),
                        render: (setting) => {
                            setting.addTextArea((text) => {
                                text.setValue(this.settings.commitMessage);
                                text.onChange(async (value) => {
                                    this.settings.commitMessage = value;
                                    await this.plugin.saveSettings();
                                });
                                setting.addButton((button) =>
                                    button
                                        .setIcon("reset")
                                        .setTooltip(
                                            t('Set to default: "{message}"', {
                                                message:
                                                    DEFAULT_SETTINGS.commitMessage,
                                            })
                                        )
                                        .onClick(() => {
                                            text.setValue(
                                                DEFAULT_SETTINGS.commitMessage
                                            );
                                            text.onChanged();
                                        })
                                );
                            });
                        },
                    },
                    {
                        name: t("Commit message script"),
                        desc: t(
                            "Run with 'sh -c' to generate a commit message. Placeholders: {{hostname}}, {{date}}."
                        ),
                        visible: () => Platform.isDesktopApp,
                        control: { type: "text", key: "commitMessageScript" },
                    },
                    {
                        name: t("{{date}} placeholder format"),
                        render: (setting) => {
                            setting.addMomentFormat((text) =>
                                text
                                    .setDefaultFormat(
                                        this.settings.commitDateFormat
                                    )
                                    .setValue(this.settings.commitDateFormat)
                                    .onChange(async (value) => {
                                        await this.setControlValue(
                                            "commitDateFormat",
                                            value
                                        );
                                    })
                            );
                            const momentLink = createEl("a", {
                                text: t("Moment.js documentation"),
                                href: FORMAT_STRING_REFERENCE_URL,
                                attr: { target: "_blank" },
                            });
                            setting.descEl.append(
                                tDom(
                                    "Example: {example}. See {link} for more formats.",
                                    {
                                        example: DATE_TIME_FORMAT_SECONDS,
                                        link: momentLink,
                                    }
                                )
                            );
                        },
                    },
                    {
                        name: t("{{hostname}} placeholder replacement"),
                        desc: t(
                            "Set a hostname for this device. Defaults to the OS hostname on desktop."
                        ),
                        render: (setting) => {
                            setting.addText((text) =>
                                text
                                    .setValue(
                                        this.plugin.localStorage.getHostname() ??
                                            ""
                                    )
                                    .onChange((value) =>
                                        this.plugin.localStorage.setHostname(
                                            value
                                        )
                                    )
                            );
                        },
                    },
                    {
                        name: t("Preview commit message"),
                        render: (setting) => {
                            setting.addButton((button) =>
                                button
                                    .setButtonText(t("Preview"))
                                    .onClick(async () => {
                                        const preview =
                                            await this.plugin.gitManager.formatCommitMessage(
                                                this.settings.commitMessage
                                            );
                                        new Notice(preview);
                                    })
                            );
                        },
                    },
                    this.toggle(
                        t(
                            "List filenames affected by commit in the commit body"
                        ),
                        "listChangedFilesInMessageBody"
                    ),
                ],
            },
            {
                type: "page",
                name: t("Sync"),
                desc: t("Pull, merge, and commit-and-sync behavior."),
                visible: ready,
                items: [
                    {
                        type: "group",
                        heading: t("Pull"),
                        items: [
                            {
                                ...this.dropdown(
                                    t("Merge strategy"),
                                    "syncMethod",
                                    {
                                        merge: t("Merge"),
                                        rebase: t("Rebase"),
                                        reset: t(
                                            "Other sync service (update HEAD only)"
                                        ),
                                    },
                                    t("How to integrate remote commits.")
                                ),
                                visible: desktop,
                            },
                            {
                                ...this.dropdown(
                                    t("Auto-stash changes when rebasing"),
                                    "rebaseAutoStash",
                                    {
                                        enabled: t("Enabled"),
                                        disabled: t("Disabled"),
                                        "git-config": t(
                                            "Use Git configuration"
                                        ),
                                    },
                                    t(
                                        "Stash local changes before rebasing and restore them afterward. Restoring may produce conflicts."
                                    )
                                ),
                                visible: () =>
                                    desktop() &&
                                    this.settings.syncMethod === "rebase",
                            },
                            this.dropdown(
                                t("Merge strategy on conflicts"),
                                "mergeStrategy",
                                {
                                    none: t("None (Git default)"),
                                    ours: t("Our changes"),
                                    theirs: t("Their changes"),
                                },
                                t(
                                    "Choose which side to favor when pulling remote changes."
                                )
                            ),
                            this.toggle(
                                t("Pull on startup"),
                                "autoPullOnBoot",
                                t(
                                    "Automatically pull commits when Obsidian starts."
                                )
                            ),
                        ],
                    },
                    {
                        type: "group",
                        heading: t("Commit-and-sync"),
                        items: [
                            {
                                name: t("Push on commit-and-sync"),
                                desc: t(
                                    "Push after committing. Disabling turns commit-and-sync into a local commit, with an optional pull."
                                ),
                                render: (setting) => {
                                    setting.addToggle((toggle) =>
                                        toggle
                                            .setValue(
                                                !this.settings.disablePush
                                            )
                                            .onChange(async (value) => {
                                                this.settings.disablePush =
                                                    !value;
                                                await this.plugin.saveSettings();
                                                this.refreshDomState();
                                            })
                                    );
                                },
                            },
                            this.toggle(
                                t("Pull on commit-and-sync"),
                                "pullBeforePush",
                                t("Pull commits as part of commit-and-sync.")
                            ),
                            {
                                ...this.toggle(
                                    t("Squash commits before push"),
                                    "squashCommitsBeforePush",
                                    t(
                                        "Combine local unpushed commits into one before pushing. No force-push is needed."
                                    )
                                ),
                                visible: desktop,
                            },
                        ],
                    },
                ],
            },
            {
                type: "page",
                name: t("Editor"),
                desc: t(
                    "Merge conflict resolution, hunk controls, and line author information."
                ),
                visible: ready,
                items: [
                    this.dropdown(
                        t("Show merge conflict resolution"),
                        "conflictResolutionMode",
                        {
                            both: t("Both editing modes"),
                            "live-preview": t("Live Preview only"),
                            source: t("Source mode only"),
                            disabled: t("Disabled"),
                        },
                        t(
                            "Choose where conflict highlights and resolution buttons appear."
                        )
                    ),
                    {
                        type: "group",
                        heading: t("Hunk management"),
                        visible: desktop,
                        items: [
                            this.toggle(
                                t("Signs"),
                                "hunks.showSigns",
                                t(
                                    "Show colored change markers in the editor and stage, reset, or preview hunks."
                                )
                            ),
                            this.toggle(
                                t("Hunk commands"),
                                "hunks.hunkCommands",
                                t(
                                    "Commands to stage and reset hunks and navigate between them."
                                )
                            ),
                            this.dropdown(
                                t("Show line changes in the status bar"),
                                "hunks.statusBar",
                                {
                                    disabled: t("Disabled"),
                                    colored: t("Colored"),
                                    monochrome: t("Monochrome"),
                                }
                            ),
                        ],
                    },
                    {
                        type: "page",
                        name: t("Line author information"),
                        desc: t(
                            "Commit hash, author, date, and age coloring next to each line."
                        ),
                        visible: desktop,
                        page: () => new LineAuthorSettingsPage(this),
                    },
                ],
            },
            {
                type: "page",
                name: t("Views"),
                desc: t("History, source control, and diff views."),
                items: [
                    {
                        type: "group",
                        heading: t("Source control view"),
                        items: [
                            this.toggle(
                                t(
                                    "Automatically refresh source control view on file changes"
                                ),
                                "refreshSourceControl",
                                t(
                                    "Disable on slower machines if this causes lag."
                                )
                            ),
                            {
                                name: t("Source control view refresh interval"),
                                desc: t(
                                    "Milliseconds to wait after a file change before refreshing. Minimum 500."
                                ),
                                control: {
                                    type: "number",
                                    key: "refreshSourceControlTimer",
                                    min: 500,
                                    step: 1,
                                    validate: validateInteger,
                                },
                            },
                        ],
                    },
                    {
                        type: "group",
                        heading: t("Diff view"),
                        items: [
                            {
                                ...this.dropdown(
                                    t("Diff view style"),
                                    "diffStyle",
                                    {
                                        split: t("Split"),
                                        git_unified: t("Unified"),
                                    },
                                    t(
                                        "Split mode creates an editable diff in the editor, which may differ from Git's diff."
                                    )
                                ),
                                visible: desktop,
                            },
                            {
                                name: t(
                                    "Split diff computation time limit (ms)"
                                ),
                                desc: t(
                                    "Maximum milliseconds to compute a detailed split diff. Read-only diffs use ten times this value."
                                ),
                                visible: desktop,
                                control: {
                                    type: "number",
                                    key: "diffTimeout",
                                    min: 1,
                                    step: 1,
                                    validate: validateInteger,
                                },
                            },
                        ],
                    },
                    {
                        type: "group",
                        heading: t("History view"),
                        items: [
                            this.dropdown(
                                t("Show author"),
                                "authorInHistoryView",
                                {
                                    hide: t("Hide"),
                                    full: t("Full"),
                                    initials: t("Initials"),
                                },
                                t("Show the commit author in the history view.")
                            ),
                            this.toggle(
                                t("Show date"),
                                "dateInHistoryView",
                                t("Uses the {{date}} placeholder format.")
                            ),
                        ],
                    },
                ],
            },
            {
                type: "page",
                name: t("Interface"),
                desc: t("Notifications, status bar, and file menu."),
                items: [
                    this.toggle(
                        t("Show informational notifications"),
                        "showInformationalNotifications",
                        t(
                            "Show notices about Git operations. The status bar still shows updates when this is off."
                        )
                    ),
                    this.toggle(
                        t("Show error notifications"),
                        "showErrorNotices",
                        t("Show error notices for Git operations.")
                    ),
                    {
                        ...this.toggle(
                            t("Show notifications when nothing changed"),
                            "showNoChangesNotifications",
                            t(
                                "Also notify when a commit or push finds no changes."
                            )
                        ),
                        visible: () => !this.settings.disablePopups,
                    },
                    this.toggle(
                        t("Show status bar"),
                        "showStatusBar",
                        t("Restart Obsidian for this change to take effect.")
                    ),
                    this.toggle(
                        t("File menu integration"),
                        "showFileMenu",
                        t(
                            "Add Stage, Unstage, and Add to .gitignore actions to the file menu."
                        )
                    ),
                    this.toggle(
                        t("Show branch status bar"),
                        "showBranchStatusBar",
                        t("Restart Obsidian for this change to take effect.")
                    ),
                    this.toggle(
                        t("Show the count of modified files in the status bar"),
                        "changedFilesInStatusBar"
                    ),
                ],
            },
            {
                type: "page",
                name: t("Identity"),
                desc: t("Authentication and commit author."),
                items: [
                    {
                        name: t("Username on your Git server"),
                        visible: mobile,
                        render: (setting) => {
                            setting.addText((text) =>
                                text
                                    .setValue(
                                        this.plugin.localStorage.getUsername() ??
                                            ""
                                    )
                                    .onChange((value) =>
                                        this.plugin.localStorage.setUsername(
                                            value
                                        )
                                    )
                            );
                        },
                    },
                    {
                        name: t("Git server password or access token"),
                        desc: t(
                            "Select or create a secret stored on this device for this vault."
                        ),
                        visible: mobile,
                        render: (setting) => {
                            setting.addComponent((el) =>
                                new SecretComponent(this.app, el)
                                    .setValue(
                                        this.settings.gitServerPasswordSecret
                                    )
                                    .onChange(async (value) => {
                                        this.settings.gitServerPasswordSecret =
                                            value ?? "";
                                        await this.plugin.saveSettings();
                                    })
                            );
                        },
                    },
                    {
                        name: t("Repository author name"),
                        desc: Platform.isDesktopApp
                            ? t(
                                  "Changes only this repository's Git config. Leave blank to use the global author name, if configured."
                              )
                            : t(
                                  "Saved in this repository's Git config. Mobile Git has no global author name fallback."
                              ),
                        visible: ready,
                        render: (setting) => {
                            this.renderRepositoryAuthor(setting, "user.name");
                        },
                    },
                    {
                        name: t("Repository author email"),
                        desc: Platform.isDesktopApp
                            ? t(
                                  "Changes only this repository's Git config. Leave blank to use the global author email, if configured."
                              )
                            : t(
                                  "Saved in this repository's Git config. Mobile Git has no global author email fallback."
                              ),
                        visible: ready,
                        render: (setting) => {
                            this.renderRepositoryAuthor(setting, "user.email");
                        },
                    },
                ],
            },
            {
                type: "page",
                name: t("Advanced"),
                desc: t(
                    "Repository paths, Git environment, and device options."
                ),
                items: [
                    {
                        ...this.toggle(
                            t("Update submodules"),
                            "updateSubmodules",
                            t(
                                "Commit-and-sync and pull update submodules. Tracking branches must be configured for each submodule."
                            )
                        ),
                        visible: desktop,
                    },
                    {
                        ...this.toggle(
                            t("Submodule recurse checkout/switch"),
                            "submoduleRecurseCheckout",
                            t(
                                "Recurse checkout on submodules when switching the root repository."
                            )
                        ),
                        visible: () =>
                            desktop() && this.settings.updateSubmodules,
                    },
                    this.toggle(
                        t("Limit file operations to the vault"),
                        "limitToVault",
                        t(
                            "Limit status, staging, unstaging, discarding, and submodule updates to the vault where possible. Configured auto commit globs take precedence for automatic staging. Repository history and remote actions remain repository-wide."
                        )
                    ),
                    {
                        name: t("Git inactivity timeout (seconds)"),
                        desc: t(
                            "Abort Git commands after this many seconds without output. Progress output resets the timer. Set to 0 to disable. Restart Obsidian to apply."
                        ),
                        visible: desktop,
                        control: {
                            type: "number",
                            key: "gitTimeout",
                            min: 0,
                            step: 1,
                            validate: validateInteger,
                        },
                    },
                    {
                        name: t("Custom Git binary path"),
                        desc: t(
                            "Path to the Git executable for a custom installation."
                        ),
                        visible: desktop,
                        render: (setting) => {
                            setting.addText((text) =>
                                text
                                    .setPlaceholder("git")
                                    .setValue(
                                        this.plugin.localStorage.getGitPath() ??
                                            ""
                                    )
                                    .onChange((value) => {
                                        void this.plugin.changeGitPath(value);
                                    })
                            );
                        },
                    },
                    {
                        ...this.toggle(
                            t("Import shell environment"),
                            "importShellEnvironment",
                            t(
                                "Use your shell's exported variables to find installed tools and SSH agents. Bash, Zsh, and Fish on macOS and Linux."
                            )
                        ),
                        visible: () => desktop() && !Platform.isWin,
                    },
                    {
                        name: t("Additional environment variables"),
                        desc: t("One KEY=VALUE pair per line."),
                        visible: desktop,
                        render: (setting) => {
                            setting.addTextArea((text) =>
                                text
                                    .setPlaceholder("GIT_DIR=/path/to/git/dir")
                                    .setValue(
                                        this.plugin.localStorage
                                            .getEnvVars()
                                            .join("\n")
                                    )
                                    .onChange((value) =>
                                        this.plugin.localStorage.setEnvVars(
                                            value.split("\n")
                                        )
                                    )
                            );
                        },
                    },
                    {
                        name: t("Additional PATH environment variable paths"),
                        desc: t("One path per line."),
                        visible: desktop,
                        render: (setting) => {
                            setting.addTextArea((text) =>
                                text
                                    .setValue(
                                        this.plugin.localStorage
                                            .getPATHPaths()
                                            .join("\n")
                                    )
                                    .onChange((value) =>
                                        this.plugin.localStorage.setPATHPaths(
                                            value.split("\n")
                                        )
                                    )
                            );
                        },
                    },
                    {
                        name: t("Reload with new environment variables"),
                        desc: t(
                            "Refresh the shell environment and apply the configured variables to Git."
                        ),
                        visible: desktop,
                        render: (setting) => {
                            setting.addButton((button) =>
                                button
                                    .setButtonText(t("Reload"))
                                    .setCta()
                                    .onClick(async () =>
                                        this.plugin.reloadGitManager()
                                    )
                            );
                        },
                    },
                    {
                        name: t("Repository folder within the vault"),
                        desc: t(
                            "Choose the folder containing the Git repository. Leave empty when the repository is at the root."
                        ),
                        control: {
                            type: "folder",
                            key: "basePath",
                            includeRoot: false,
                            validate: (path) => {
                                if (path === "") return undefined;
                                else if (path == "/")
                                    return t(
                                        "Leave empty when the repository is at the root."
                                    );
                                else if (!this.app.vault.getFolderByPath(path))
                                    return t(
                                        "Choose an existing folder in this vault."
                                    );
                                return undefined;
                            },
                        },
                    },
                    {
                        name: t("Custom Git directory path (instead of .git)"),
                        desc: t(
                            "Resolved from the custom base path or vault root. Restart Obsidian to apply. Use backslashes on Windows."
                        ),
                        control: {
                            type: "text",
                            key: "gitDir",
                            placeholder: ".git",
                        },
                    },
                    {
                        name: t("Disable on this device"),
                        desc: t("This setting is not synced."),
                        render: (setting) => {
                            setting.addToggle((toggle) =>
                                toggle
                                    .setValue(
                                        this.plugin.localStorage.getPluginDisabled()
                                    )
                                    .onChange((value) => {
                                        this.plugin.localStorage.setPluginDisabled(
                                            value
                                        );
                                        if (value) this.plugin.unloadPlugin();
                                        else
                                            this.plugin
                                                .init({ fromReload: true })
                                                .catch((error) =>
                                                    this.plugin.displayError(
                                                        error
                                                    )
                                                );
                                        new Notice(
                                            t(
                                                "Obsidian must be restarted for the change to take effect."
                                            )
                                        );
                                    })
                            );
                        },
                    },
                    {
                        type: "group",
                        heading: t("Debugging"),
                        items: [
                            {
                                name: t("Copy debug information"),
                                desc: t("May contain sensitive settings."),
                                render: (setting) => {
                                    setting.addButton((button) =>
                                        button
                                            .setButtonText(t("Copy"))
                                            .onClick(async () => {
                                                await window.navigator.clipboard.writeText(
                                                    JSON.stringify(
                                                        {
                                                            settings:
                                                                this.settings,
                                                            pluginVersion:
                                                                this.plugin
                                                                    .manifest
                                                                    .version,
                                                        },
                                                        null,
                                                        4
                                                    )
                                                );
                                                new Notice(
                                                    t(
                                                        "Debug information copied to clipboard. May contain sensitive information!"
                                                    )
                                                );
                                            })
                                    );
                                },
                            },
                            {
                                name: t("Debugging and logging"),
                                desc: Platform.isDesktopApp
                                    ? t(
                                          "Open the developer console with {shortcut}.",
                                          {
                                              shortcut: Platform.isMacOS
                                                  ? "CMD (⌘) + OPTION (⌥) + I"
                                                  : "CTRL + SHIFT + I",
                                          }
                                      )
                                    : "",
                                visible: () => Platform.isDesktopApp,
                            },
                        ],
                    },
                ],
            },
            {
                heading: t("Support"),
                type: "group",
                items: [
                    {
                        name: t("Donate"),
                        desc: t("Support continued development of the plugin."),
                        render: (setting) => {
                            setting.addButton((button) => {
                                const link =
                                    button.buttonEl.parentElement?.createEl(
                                        "a",
                                        {
                                            href: "https://ko-fi.com/F1F195IQ5",
                                            attr: { target: "_blank" },
                                        }
                                    );
                                link?.createEl("img", {
                                    attr: {
                                        height: "36",
                                        style: "border:0px;height:36px;",
                                        src: "https://cdn.ko-fi.com/cdn/kofi3.png?v=3",
                                        border: "0",
                                        alt: "Buy Me a Coffee at ko-fi.com",
                                    },
                                });
                                button.buttonEl.remove();
                            });
                        },
                    },
                ],
            },
        ];
    }

    public configureLineAuthorShowStatus(show: boolean) {
        this.settings.lineAuthor.show = show;
        void this.plugin.saveSettings();

        if (show) this.plugin.editorIntegration.activateLineAuthoring();
        else this.plugin.editorIntegration.deactiveLineAuthoring();
    }

    /**
     * Persists the setting {@link key} with value {@link value} and
     * refreshes the line author info views.
     */
    public async lineAuthorSettingHandler<
        K extends keyof ObsidianGitSettings["lineAuthor"],
    >(key: K, value: ObsidianGitSettings["lineAuthor"][K]): Promise<void> {
        this.settings.lineAuthor[key] = value;
        await this.plugin.saveSettings();
        this.plugin.editorIntegration.lineAuthoringFeature.refreshLineAuthorViews();
    }

    /**
     * Ensure, that certain last shown values are persistent in the settings.
     *
     * Necessary for the line author info gutter context menus.
     */
    public beforeSaveSettings() {
        const laSettings = this.settings.lineAuthor;
        if (laSettings.authorDisplay !== "hide") {
            laSettings.lastShownAuthorDisplay = laSettings.authorDisplay;
        }
        if (laSettings.dateTimeFormatOptions !== "hide") {
            laSettings.lastShownDateTimeFormatOptions =
                laSettings.dateTimeFormatOptions;
        }
    }

    public renderLineAuthorSettings(containerEl: HTMLElement): void {
        containerEl.empty();
        this.lineAuthorColorSettings.clear();

        const baseLineAuthorInfoSetting = new Setting(containerEl).setName(
            t("Show commit authoring information next to each line")
        );

        if (
            !this.plugin.editorIntegration.lineAuthoringFeature.isAvailableOnCurrentPlatform()
        ) {
            baseLineAuthorInfoSetting
                .setDesc(t("Only available on desktop currently."))
                .setDisabled(true);
        }

        baseLineAuthorInfoSetting.descEl.createEl("a", {
            href: LINE_AUTHOR_FEATURE_WIKI_LINK,
            text: t("Feature guide and quick examples"),
            attr: {
                target: "_blank",
            },
        });
        baseLineAuthorInfoSetting.descEl.createEl("br");
        baseLineAuthorInfoSetting.descEl.createSpan({
            text: t("The commit hash author n...#47eca3"),
        });
        baseLineAuthorInfoSetting.descEl.createEl("br");
        baseLineAuthorInfoSetting.descEl.createSpan({
            text: t("Hide everything, to only show the age-colored sidebar."),
        });

        baseLineAuthorInfoSetting.addToggle((toggle) =>
            toggle.setValue(this.settings.lineAuthor.show).onChange((value) => {
                this.configureLineAuthorShowStatus(value);
                this.refreshLineAuthorPage(containerEl);
            })
        );

        if (this.settings.lineAuthor.show) {
            const trackMovement = new Setting(containerEl)
                .setName(
                    t("Follow movement and copies across files and commits")
                )
                .addDropdown((dropdown) => {
                    dropdown.addOptions({
                        inactive: t("Do not follow (default)"),
                        "same-commit": t("Follow within same commit"),
                        "all-commits": t(
                            "Follow within all commits (maybe slow)"
                        ),
                    });
                    dropdown.setValue(this.settings.lineAuthor.followMovement);
                    dropdown.onChange((value) =>
                        this.lineAuthorSettingHandler(
                            "followMovement",
                            value as LineAuthorFollowMovement
                        )
                    );
                });

            trackMovement.descEl.append(
                tDom(
                    "By default (deactivated), each line only shows the newest commit where it was changed."
                ),
                createEl("br"),
                tDom(
                    "With {sameCommit}, cut-copy-paste-ing of text is followed within the same commit and the original commit of authoring will be shown.",
                    {
                        sameCommit: createEl("i", {
                            text: t("same commit"),
                        }),
                    }
                ),
                createEl("br"),
                tDom(
                    "With {allCommits}, cut-copy-paste-ing text inbetween multiple commits will be detected.",
                    {
                        allCommits: createEl("i", {
                            text: t("all commits"),
                        }),
                    }
                ),
                createEl("br"),
                tDom(
                    "It uses {gitBlame} and for matches (at least {minLength} characters) within the same (or all) commit(s), {originating} commit's information is shown.",
                    {
                        gitBlame: createEl("a", {
                            href: "https://git-scm.com/docs/git-blame",
                            text: "git-blame",
                            attr: { target: "_blank" },
                        }),
                        minLength:
                            GIT_LINE_AUTHORING_MOVEMENT_DETECTION_MINIMAL_LENGTH,
                        originating: createEl("em", {
                            text: t("the originating"),
                        }),
                    }
                )
            );

            new Setting(containerEl)
                .setName(t("Show commit hash"))
                .addToggle((tgl) => {
                    tgl.setValue(this.settings.lineAuthor.showCommitHash);
                    tgl.onChange((value: boolean) =>
                        this.lineAuthorSettingHandler("showCommitHash", value)
                    );
                });

            new Setting(containerEl)
                .setName(t("Author name display"))
                .setDesc(t("If and how the author is displayed"))
                .addDropdown((dropdown) => {
                    const options: Record<LineAuthorDisplay, string> = {
                        hide: t("Hide"),
                        initials: t("Initials (default)"),
                        "first name": t("First name"),
                        "last name": t("Last name"),
                        full: t("Full name"),
                    };
                    dropdown.addOptions(options);
                    dropdown.setValue(this.settings.lineAuthor.authorDisplay);

                    dropdown.onChange(async (value) =>
                        this.lineAuthorSettingHandler(
                            "authorDisplay",
                            value as LineAuthorDisplay
                        )
                    );
                });

            new Setting(containerEl)
                .setName(t("Authoring date display"))
                .setDesc(t("If and how the date and...#490b53"))
                .addDropdown((dropdown) => {
                    const options: Record<
                        LineAuthorDateTimeFormatOptions,
                        string
                    > = {
                        hide: t("Hide"),
                        date: t("Date (default)"),
                        datetime: t("Date and time"),
                        "natural language": t("Natural language"),
                        custom: t("Custom"),
                    };
                    dropdown.addOptions(options);
                    dropdown.setValue(
                        this.settings.lineAuthor.dateTimeFormatOptions
                    );

                    dropdown.onChange(async (value) => {
                        await this.lineAuthorSettingHandler(
                            "dateTimeFormatOptions",
                            value as LineAuthorDateTimeFormatOptions
                        );
                        this.refreshLineAuthorPage(containerEl);
                    });
                });

            if (this.settings.lineAuthor.dateTimeFormatOptions === "custom") {
                const dateTimeFormatCustomStringSetting = new Setting(
                    containerEl
                );

                dateTimeFormatCustomStringSetting
                    .setName(t("Custom authoring date format"))
                    .addText((cb) => {
                        cb.setValue(
                            this.settings.lineAuthor.dateTimeFormatCustomString
                        );
                        cb.setPlaceholder("YYYY-MM-DD HH:mm");

                        cb.onChange(async (value) => {
                            await this.lineAuthorSettingHandler(
                                "dateTimeFormatCustomString",
                                value
                            );
                            this.setCustomDateTimeDescription(
                                dateTimeFormatCustomStringSetting.descEl,
                                value
                            );
                        });
                    });

                this.setCustomDateTimeDescription(
                    dateTimeFormatCustomStringSetting.descEl,
                    this.settings.lineAuthor.dateTimeFormatCustomString
                );
            }

            const timezoneSetting = new Setting(containerEl)
                .setName(t("Authoring date display timezone"))
                .addDropdown((dropdown) => {
                    const options: Record<LineAuthorTimezoneOption, string> = {
                        "viewer-local": t("My local (default)"),
                        "author-local": t("Author s local...#455109"),
                        utc0000: t("UTC+0000/Z"),
                    };
                    dropdown.addOptions(options);
                    dropdown.setValue(
                        this.settings.lineAuthor.dateTimeTimezone
                    );

                    dropdown.onChange(async (value) =>
                        this.lineAuthorSettingHandler(
                            "dateTimeTimezone",
                            value as LineAuthorTimezoneOption
                        )
                    );
                });
            timezoneSetting.descEl.empty();
            timezoneSetting.descEl.append(
                tDom(
                    "The time-zone in which the authoring date should be shown. Either your local time-zone (default), the author's time-zone during commit creation or {utc}.",
                    {
                        utc: createEl("a", {
                            text: "UTC±00:00",
                            href: "https://en.wikipedia.org/wiki/UTC%C2%B100:00",
                        }),
                    }
                )
            );

            const oldestAgeSetting = new Setting(containerEl).setName(
                t("Oldest age in coloring")
            );

            this.setOldestAgeDescription(
                oldestAgeSetting.descEl,
                this.settings.lineAuthor.coloringMaxAge
            );

            oldestAgeSetting.addText((text) => {
                text.setPlaceholder("1y");
                text.setValue(this.settings.lineAuthor.coloringMaxAge);
                text.onChange(async (value) => {
                    const duration = parseColoringMaxAgeDuration(value);
                    const valid = duration !== undefined;
                    this.setOldestAgeDescription(
                        oldestAgeSetting.descEl,
                        value
                    );
                    if (valid) {
                        await this.lineAuthorSettingHandler(
                            "coloringMaxAge",
                            value
                        );
                        this.refreshColorSettingsName("oldest");
                    }
                });
            });

            this.createColorSetting("newest", containerEl);
            this.createColorSetting("oldest", containerEl);

            const textColorSetting = new Setting(containerEl)
                .setName(t("Text color"))
                .addText((field) => {
                    field.setValue(this.settings.lineAuthor.textColorCss);
                    field.onChange(async (value) => {
                        await this.lineAuthorSettingHandler(
                            "textColorCss",
                            value
                        );
                    });
                });
            textColorSetting.descEl.empty();
            textColorSetting.descEl.append(
                tDom("The CSS color of the gutter text."),
                createEl("br"),
                createEl("br"),
                tDom(
                    "It is highly recommended to use {cssVars} defined by themes (e.g. {var1} or {var2}), because they automatically adapt to theme changes.",
                    {
                        cssVars: createEl("a", {
                            text: t("CSS variables"),
                            href: "https://developer.mozilla.org/en-US/docs/Web/CSS/Using_CSS_custom_properties",
                        }),
                        var1: createEl("pre", {
                            text: "var(--text-muted)",
                            attr: { style: "display:inline" },
                        }),
                        var2: createEl("pre", {
                            text: "var(--text-on-accent)",
                            attr: { style: "display:inline" },
                        }),
                    }
                ),
                createEl("br"),
                createEl("br"),
                tDom("See: {link}", {
                    link: createEl("a", {
                        text: t("List of available CSS variables in Obsidian"),
                        href: "https://github.com/obsidian-community/obsidian-theme-template/blob/main/obsidian.css",
                    }),
                })
            );

            const ignoreWhitespaceSetting = new Setting(containerEl)
                .setName(t("Ignore whitespace and newlines in changes"))
                .addToggle((tgl) => {
                    tgl.setValue(this.settings.lineAuthor.ignoreWhitespace);
                    tgl.onChange((value) =>
                        this.lineAuthorSettingHandler("ignoreWhitespace", value)
                    );
                });
            ignoreWhitespaceSetting.descEl.empty();
            ignoreWhitespaceSetting.descEl.createSpan({
                text: t(
                    "Whitespace and newlines are interpreted as part of the document and in changes by default (hence not ignored). This makes the last line being shown as 'changed' when a new subsequent line is added, even if the previously last line's text is the same."
                ),
            });
            ignoreWhitespaceSetting.descEl.createEl("br");
            ignoreWhitespaceSetting.descEl.createSpan({
                text: t(
                    "If you don't care about purely-whitespace changes (e.g. list nesting / quote indentation changes), then activating this will provide more meaningful change detection."
                ),
            });
        }
    }

    private createColorSetting(
        which: "oldest" | "newest",
        containerEl: HTMLElement
    ) {
        const setting = new Setting(containerEl).setName("").addText((text) => {
            const color = pickColor(which, this.settings.lineAuthor);
            const defaultColor = pickColor(which, DEFAULT_SETTINGS.lineAuthor);
            text.setPlaceholder(rgbToString(defaultColor));
            text.setValue(rgbToString(color));
            text.onChange(async (colorNew) => {
                const rgb = convertToRgb(colorNew);
                if (rgb !== undefined) {
                    const key = which === "newest" ? "colorNew" : "colorOld";
                    await this.lineAuthorSettingHandler(key, rgb);
                }
                this.refreshColorSettingsDesc(which, rgb);
            });
        });
        this.lineAuthorColorSettings.set(which, setting);

        this.refreshColorSettingsName(which);
        this.refreshColorSettingsDesc(
            which,
            pickColor(which, this.settings.lineAuthor)
        );
    }

    private refreshColorSettingsName(which: "oldest" | "newest") {
        const settingsDom = this.lineAuthorColorSettings.get(which);
        if (settingsDom) {
            const whichDescriber =
                which === "oldest"
                    ? t("oldest ({age} or older)", {
                          age: this.settings.lineAuthor.coloringMaxAge,
                      })
                    : t("newest");
            settingsDom.nameEl.setText(
                t("Color for {target} commits", { target: whichDescriber })
            );
        }
    }

    private refreshColorSettingsDesc(which: "oldest" | "newest", rgb?: RGB) {
        const settingsDom = this.lineAuthorColorSettings.get(which);
        if (settingsDom) {
            this.colorSettingPreviewDesc(
                settingsDom.descEl,
                which,
                this.settings.lineAuthor,
                rgb !== undefined
            );
        }
    }

    private colorSettingPreviewDesc(
        descEl: HTMLElement,
        which: "oldest" | "newest",
        laSettings: LineAuthorSettings,
        colorIsValid: boolean
    ): void {
        descEl.empty();
        descEl.createSpan({
            text: t(
                "Supports 'rgb(r,g,b)', 'hsl(h,s,l)', hex (#) and named colors (e.g. 'black', 'purple'). Color preview: "
            ),
        });

        const rgbStr = colorIsValid
            ? previewColor(which, laSettings)
            : `rgba(127,127,127,0.3)`;
        const today = moment.unix(moment.now() / 1000).format("YYYY-MM-DD");
        const text = colorIsValid
            ? `abcdef Author Name ${today}`
            : t("invalid color");

        descEl.createDiv({
            text: text,
            cls: "line-author-settings-preview",
            attr: {
                style: `background-color: ${rgbStr}; width: 30ch;`,
            },
        });
    }

    private setCustomDateTimeDescription(
        descEl: HTMLElement,
        dateTimeFormatCustomString: string
    ): void {
        descEl.empty();
        const formattedDateTime = moment().format(dateTimeFormatCustomString);
        descEl.append(
            tDom("{link} to display the authoring date.", {
                link: createEl("a", {
                    text: t("Format string"),
                    href: FORMAT_STRING_REFERENCE_URL,
                }),
            }),
            createEl("br"),
            document.createTextNode(
                t("Currently: {value}", { value: formattedDateTime })
            )
        );
    }

    private setOldestAgeDescription(
        descEl: HTMLElement,
        coloringMaxAge: string
    ): void {
        const duration = parseColoringMaxAgeDuration(coloringMaxAge);
        const durationString =
            duration !== undefined
                ? t("{days} days", { days: duration.asDays() })
                : t("invalid!");
        descEl.empty();
        descEl.createSpan({
            text: t(
                'The oldest age in the line author coloring. Everything older will have the same color.\nSmallest valid age is "1d". Currently: {duration}',
                { duration: durationString }
            ),
        });
    }

    private refreshLineAuthorPage(containerEl: HTMLElement): void {
        window.clearTimeout(this.lineAuthorRefreshTimer);
        this.lineAuthorRefreshTimer = window.setTimeout(() => {
            this.lineAuthorRefreshTimer = undefined;
            if (containerEl.isConnected)
                this.renderLineAuthorSettings(containerEl);
        }, 80);
    }

    public cancelLineAuthorRefresh(): void {
        window.clearTimeout(this.lineAuthorRefreshTimer);
        this.lineAuthorRefreshTimer = undefined;
        this.lineAuthorColorSettings.clear();
    }
}

// Color previews and formatted descriptions depend on live input, so this
// sub-page keeps its custom rows while the surrounding navigation is declarative.
class LineAuthorSettingsPage extends SettingPage {
    title = t("Line author information");

    constructor(private tab: ObsidianGitSettingsTab) {
        super();
    }

    display(): void {
        this.tab.renderLineAuthorSettings(this.containerEl);
    }

    hide(): void {
        this.tab.cancelLineAuthorRefresh();
        super.hide();
    }
}

export function pickColor(
    which: "oldest" | "newest",
    las: LineAuthorSettings
): RGB {
    return which === "oldest" ? las.colorOld : las.colorNew;
}

export function parseColoringMaxAgeDuration(
    durationString: string
): moment.Duration | undefined {
    // https://momentjs.com/docs/#/durations/creating/
    const duration = moment.duration("P" + durationString.toUpperCase());
    return duration.isValid() && duration.asDays() && duration.asDays() >= 1
        ? duration
        : undefined;
}
