import {
  useLayoutEffect,
  useRef,
  type ClipboardEvent,
  type Dispatch,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from "react";
import type { ExtensionFlagValues, SessionUsageSnapshot } from "@pi-gui/session-driver";
import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import type {
  ComposerAttachment,
  QueuedComposerMessage,
  SessionExtensionNoticeRecord,
  SessionRecord,
} from "../../../contracts/desktop-state";
import type { MentionOption } from "./hooks/use-mention-menu";
import { ArrowUpIcon, PlusIcon, StopSquareIcon } from "../../ui/icons";
import { ActivityBeam } from "../../ui/activity-beam";
import type {
  ComposerSlashCommand,
  ComposerSlashCommandSection,
  ComposerSlashOption,
  ComposerSlashOptionEmptyState,
} from "./composer-commands";
import { ComposerSurface } from "./composer-surface";
import { VoiceInputButton } from "./voice/voice-input-button";
import { AnnotationChip } from "./annotations/annotation-chip";
import type { TranscriptAnnotations } from "./annotations/use-transcript-annotations";
import { ModelOnboardingNoticeBanner } from "../settings/model-onboarding-notice";
import type {
  ModelOnboardingState,
  ModelOnboardingSettingsSection,
} from "../settings/model-onboarding";
import { ContextMeter } from "./context-meter";
import { ModelSelector } from "./model-selector";
import { PermissionSelector, runtimeHasPermissions } from "./permission-selector";
import type { SessionPermission } from "../../../contracts/session-permission";
import { ExtensionNotices } from "../extensions/extension-notices";
import { ComposerStashMenu } from "./composer-stash-menu";
import { ComposerUsageLimitNotice } from "../usage/account-state";
import type { StashedDraft } from "./composer-stash";
import { ExtensionFlagsBadge } from "../threads/extension-flags-selector";
import type { ExtensionDockModel } from "../extensions/extension-session-ui";

interface ComposerPanelProps {
  readonly preparingTaskDraft?: boolean;
  readonly dockedAbove?: ReactNode;
  /** Parked drafts are kept per chat under this key. */
  readonly chatKey: string;
  readonly onParkedDraft: () => void;
  readonly onRestoreParkedDraft: (draft: StashedDraft) => Promise<void>;
  readonly onComposerError: (message: string) => void;
  readonly selectedSession: SessionRecord;
  readonly lastError?: string;
  readonly runtime?: RuntimeSnapshot;
  readonly usage?: SessionUsageSnapshot;
  /** Flag values this thread's pi session started with. */
  readonly extensionFlags?: ExtensionFlagValues;
  readonly activeSlashCommand?: ComposerSlashCommand;
  readonly activeSlashCommandMeta?: string;
  readonly composerDraft: string;
  readonly setComposerDraft: Dispatch<SetStateAction<string>>;
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly attachments: readonly ComposerAttachment[];
  readonly queuedMessages: readonly QueuedComposerMessage[];
  readonly editingQueuedMessageId?: string;
  readonly provider: string | undefined;
  readonly modelId: string | undefined;
  readonly thinkingLevel: string | undefined;
  readonly slashSections: readonly ComposerSlashCommandSection[];
  readonly slashOptions: readonly ComposerSlashOption[];
  readonly selectedSlashCommand?: ComposerSlashCommand;
  readonly selectedSlashOption?: ComposerSlashOption;
  readonly showSlashMenu: boolean;
  readonly showSlashOptionMenu: boolean;
  readonly slashOptionEmptyState?: ComposerSlashOptionEmptyState;
  readonly onClearSlashCommand: () => void;
  readonly onComposerKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  readonly onComposerPaste: (event: ClipboardEvent<HTMLDivElement>) => void;
  readonly onComposerDrop: (event: DragEvent<HTMLDivElement>) => void;
  readonly onPickAttachments: () => void;
  readonly onRemoveAttachment: (attachmentId: string) => void;
  readonly onEditQueuedMessage: (messageId: string) => void;
  readonly onCancelQueuedEdit: () => void;
  readonly onRemoveQueuedMessage: (messageId: string) => void;
  readonly onSteerQueuedMessage: (messageId: string) => void;
  readonly onSelectSlashCommand: (command: ComposerSlashCommand) => void;
  readonly onSelectSlashOption: (option: ComposerSlashOption) => void;
  readonly onSetModel: (provider: string, modelId: string) => void;
  readonly onSetThinking: (level: string) => void;
  /** The chat's reported Pi permission; `null` if unrecognized, `undefined` before it reports one. */
  readonly permission?: SessionPermission | null;
  readonly onSetPermission: (permission: SessionPermission) => void;
  readonly modelOnboarding: ModelOnboardingState;
  readonly onOpenModelSettings: (section: ModelOnboardingSettingsSection) => void;
  readonly onSubmit: () => void;
  readonly onStop: () => void;
  readonly showMentionMenu: boolean;
  readonly mentionOptions: readonly MentionOption[];
  readonly selectedMentionIndex: number;
  readonly onSelectMention: (option: MentionOption) => void;
  readonly onEnableMentionExtension: (
    option: Extract<MentionOption, { kind: "extension" }>,
  ) => void;
  readonly pinnedCards?: ReactNode;
  readonly extensionDock?: ExtensionDockModel;
  readonly extensionDockExpanded: boolean;
  readonly onToggleExtensionDock: () => void;
  readonly onDismissExtensionDock: () => void;
  readonly extensionNotices?: readonly SessionExtensionNoticeRecord[];
  readonly annotations: TranscriptAnnotations;
}

export function ComposerPanel({
  preparingTaskDraft = false,
  dockedAbove,
  chatKey,
  onParkedDraft,
  onRestoreParkedDraft,
  onComposerError,
  selectedSession,
  lastError,
  runtime,
  usage,
  extensionFlags,
  activeSlashCommand,
  activeSlashCommandMeta,
  composerDraft,
  setComposerDraft,
  composerRef,
  attachments,
  queuedMessages,
  editingQueuedMessageId,
  provider,
  modelId,
  thinkingLevel,
  slashSections,
  slashOptions,
  selectedSlashCommand,
  selectedSlashOption,
  showSlashMenu,
  showSlashOptionMenu,
  slashOptionEmptyState,
  onClearSlashCommand,
  onComposerKeyDown,
  onComposerPaste,
  onComposerDrop,
  onPickAttachments,
  onRemoveAttachment,
  onEditQueuedMessage,
  onCancelQueuedEdit,
  onRemoveQueuedMessage,
  onSteerQueuedMessage,
  onSelectSlashCommand,
  onSelectSlashOption,
  onSetModel,
  onSetThinking,
  permission,
  onSetPermission,
  modelOnboarding,
  onOpenModelSettings,
  onSubmit,
  onStop,
  showMentionMenu,
  mentionOptions,
  selectedMentionIndex,
  onSelectMention,
  onEnableMentionExtension,
  pinnedCards,
  extensionDock,
  extensionDockExpanded,
  onToggleExtensionDock,
  onDismissExtensionDock,
  extensionNotices,
  annotations,
}: ComposerPanelProps) {
  const hasComposerInput =
    composerDraft.trim().length > 0 || attachments.length > 0 || annotations.list.length > 0;
  const running = selectedSession.status === "running";
  const primaryActionIsStop = running && !hasComposerInput;
  const footerRef = useComposerOverlap();

  return (
    <footer className="composer" aria-busy={preparingTaskDraft} ref={footerRef}>
      <div className="conversation conversation--composer" inert={preparingTaskDraft}>
        <ExtensionNotices notices={extensionNotices} />
        {dockedAbove}
        {/* The libraries.dev beam travels around the composer while a request or task runs. */}
        <ActivityBeam
          active={running || preparingTaskDraft}
          className="composer__beam"
          preset="composer"
        >
          <ComposerSurface
            lastError={lastError}
            activeSlashCommand={activeSlashCommand}
            activeSlashCommandMeta={activeSlashCommandMeta}
            topNotice={
              <>
                <ModelOnboardingNoticeBanner
                  notice={modelOnboarding.notice}
                  onOpenSettings={onOpenModelSettings}
                />
                <ComposerUsageLimitNotice provider={provider} />
              </>
            }
            composerDraft={composerDraft}
            setComposerDraft={setComposerDraft}
            composerRef={composerRef}
            attachments={attachments}
            queuedMessages={queuedMessages}
            editingQueuedMessageId={editingQueuedMessageId}
            slashSections={slashSections}
            slashOptions={slashOptions}
            selectedSlashCommand={selectedSlashCommand}
            selectedSlashOption={selectedSlashOption}
            showSlashMenu={showSlashMenu}
            showSlashOptionMenu={showSlashOptionMenu}
            slashOptionEmptyState={slashOptionEmptyState}
            onClearSlashCommand={onClearSlashCommand}
            onComposerKeyDown={onComposerKeyDown}
            onComposerPaste={onComposerPaste}
            onComposerDrop={onComposerDrop}
            onRemoveAttachment={onRemoveAttachment}
            onEditQueuedMessage={onEditQueuedMessage}
            onCancelQueuedEdit={onCancelQueuedEdit}
            onRemoveQueuedMessage={onRemoveQueuedMessage}
            onSteerQueuedMessage={onSteerQueuedMessage}
            onSelectSlashCommand={onSelectSlashCommand}
            onSelectSlashOption={onSelectSlashOption}
            showMentionMenu={showMentionMenu}
            mentionOptions={mentionOptions}
            selectedMentionIndex={selectedMentionIndex}
            onSelectMention={onSelectMention}
            onEnableMentionExtension={onEnableMentionExtension}
            textareaLabel="Composer"
            textareaTestId="composer"
            textareaPlaceholder="Message Pegasus"
            pinnedCards={pinnedCards}
            extensionDock={extensionDock}
            extensionDockExpanded={extensionDockExpanded}
            onToggleExtensionDock={onToggleExtensionDock}
            onDismissExtensionDock={onDismissExtensionDock}
            annotationChip={
              <AnnotationChip annotations={annotations.list} onRemove={annotations.remove} />
            }
            footer={
              <div className="composer__footer">
                <div className="composer__footer-row">
                  <div className="composer__config">
                    <ModelSelector
                      runtime={runtime}
                      provider={provider}
                      modelId={modelId}
                      thinkingLevel={thinkingLevel}
                      disabled={running}
                      unselectedModelLabel={modelOnboarding.unselectedModelLabel}
                      emptyModelTitle={modelOnboarding.emptyModelTitle}
                      onSetModel={onSetModel}
                      onSetThinking={onSetThinking}
                    />
                    {permission !== undefined || runtimeHasPermissions(runtime) ? (
                      <PermissionSelector
                        permission={permission ?? null}
                        disabled={running}
                        onSetPermission={onSetPermission}
                      />
                    ) : null}
                    <ExtensionFlagsBadge values={extensionFlags} />
                    <ContextMeter usage={usage} />
                  </div>
                  <div className="composer__actions">
                    <ComposerStashMenu
                      chatKey={chatKey}
                      draft={composerDraft}
                      attachments={attachments}
                      onParked={onParkedDraft}
                      onRestore={onRestoreParkedDraft}
                      onError={onComposerError}
                    />
                    <button
                      aria-label="Attach files"
                      className="icon-button composer__attach"
                      type="button"
                      onClick={onPickAttachments}
                    >
                      <PlusIcon />
                    </button>
                    <VoiceInputButton
                      composerRef={composerRef}
                      draft={composerDraft}
                      setDraft={setComposerDraft}
                    />
                    <button
                      aria-label={primaryActionIsStop ? "Stop run" : "Send message"}
                      className="button button--primary button--cta-icon"
                      data-testid="send"
                      type="button"
                      disabled={
                        !primaryActionIsStop &&
                        (!hasComposerInput || modelOnboarding.requiresModelSelection)
                      }
                      onClick={onSubmit}
                    >
                      {primaryActionIsStop ? <StopSquareIcon /> : <ArrowUpIcon />}
                    </button>
                  </div>
                </div>
              </div>
            }
          />
        </ActivityBeam>
      </div>
      {preparingTaskDraft ? (
        <div className="composer__footer-row">
          <p className="composer__hint" role="status" data-testid="composer-prepare-task-status">
            Preparing task… Your current draft is saved before opening it.
          </p>
          {running ? (
            <button
              aria-label="Stop run"
              className="button button--primary button--cta-icon"
              data-testid="stop-while-preparing-task"
              onClick={onStop}
              type="button"
            >
              <StopSquareIcon />
            </button>
          ) : null}
        </div>
      ) : null}
    </footer>
  );
}

/**
 * The composer floats over the bottom of the transcript as glass (main.css). It publishes its
 * height as --composer-overlap on the chat canvas, so the transcript scrolls its last rows clear
 * of it and "New activity below" sits above it.
 */
function useComposerOverlap() {
  const ref = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const footer = ref.current;
    const host = footer?.closest<HTMLElement>(".main");
    if (!footer || !host) return undefined;
    const update = () =>
      host.style.setProperty("--composer-overlap", `${Math.ceil(footer.offsetHeight)}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(footer);
    return () => {
      observer.disconnect();
      host.style.removeProperty("--composer-overlap");
    };
  }, []);
  return ref;
}
