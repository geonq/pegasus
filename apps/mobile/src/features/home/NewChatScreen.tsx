import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import * as Haptics from "expo-haptics";
import * as ImagePicker from "expo-image-picker";
import { useEffect, useMemo, useState } from "react";
import {
  Image,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { projectsOf } from "../../api/chats";
import type { RootStackParamList } from "../../navigation";
import { usePegasus, usePegasusStore } from "../../state/PegasusProvider";
import {
  hitSize,
  maxFontScale,
  radius,
  spacing,
  text,
  usePalette,
  useScheme,
  weight,
} from "../../theme";
import {
  EmptyState,
  Icon,
  ListGroup,
  ListRow,
  PressableScale,
  ProviderIcon,
  SegmentedControl,
  Spinner,
  TopBar,
  type MenuSection,
} from "../../ui";
import { scaledLineHeight } from "../../ui/accessibility-layout";
import { photoName } from "../chat/photo-name";
import { attachmentProblem, IMAGES_MAX_COUNT, type ImageAttachment } from "../chat/wire";
import {
  canOfferNewWorktree,
  newChatProjectId,
  newChatRuntime,
  startPrompt,
  thinkingOptions,
  type NewChatModel,
} from "./new-chat";

const LEVEL_LABELS: Record<string, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

const PLACES = [
  { id: "local", label: "This folder" },
  { id: "worktree", label: "New worktree" },
] as const;
type Place = (typeof PLACES)[number]["id"];

const sameModel = (a: NewChatModel | undefined, b: NewChatModel | undefined) =>
  a?.provider === b?.provider && a?.modelId === b?.modelId;

/**
 * Starts a chat on the PC, the way T3 drafts a new task (new-task-flow-provider.tsx,
 * DraftEnvironmentControl.tsx): the message first (it has the focus), with photos under it; then
 * one card with the project, where it runs (the project's folder or a new git worktree), the model
 * and the effort, each a Pegasus picker with the project's defaults. Start sits in the top bar as
 * the one ink button. `startThread` opens the chat in this phone's view; the chat screen replaces this.
 */
export default function NewChatScreen({
  navigation,
  route,
}: NativeStackScreenProps<RootStackParamList, "NewChat">) {
  const palette = usePalette();
  const scheme = useScheme();
  const { fontScale } = useWindowDimensions();
  const state = usePegasus((v) => v.state);
  const { loadRuntime, startThread } = usePegasusStore();
  const projects = useMemo(() => (state ? projectsOf(state) : []), [state]);
  const [picked, setPicked] = useState<string | undefined>();
  const workspaceId = newChatProjectId(picked, route.params?.workspaceId, projects);
  // Exact match only: a chat never silently starts in another project.
  const project = projects.find((entry) => entry.id === workspaceId);
  const runtime = useMemo(() => newChatRuntime(state, project?.id ?? ""), [state, project?.id]);
  const [model, setModel] = useState<NewChatModel | undefined>();
  const [level, setLevel] = useState<string | undefined>();
  const [place, setPlace] = useState<Place>("local");
  const [prompt, setPrompt] = useState("");
  const [images, setImages] = useState<readonly ImageAttachment[]>([]);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Models arrive with the project's runtime; ask the PC to load it once per project.
  useEffect(() => {
    if (project && !runtime.loaded) loadRuntime(project.id).catch(() => undefined);
  }, [project, runtime.loaded, loadRuntime]);

  const shownModel = model ?? runtime.defaultModel;
  const levels = thinkingOptions(shownModel);
  const shownLevel = level ?? runtime.defaultThinkingLevel;
  const worktreeAvailable = canOfferNewWorktree(project?.isGitRepo);
  const placeOptions = worktreeAvailable ? PLACES : [PLACES[0]];
  const shownPlace = worktreeAvailable ? place : "local";
  const promptForStart = startPrompt(prompt);
  const ready = Boolean(project && (promptForStart || images.length > 0)) && !starting;

  const start = () => {
    if (!project || !ready) {
      if (!starting) setError("Choose a project first. That project is not on this PC.");
      return;
    }
    setStarting(true);
    setError(null);
    startThread({
      rootWorkspaceId: project.id,
      environment: shownPlace,
      ...(promptForStart ? { prompt: promptForStart } : {}),
      ...(images.length > 0 ? { attachments: images } : {}),
      ...(model ? { provider: model.provider, modelId: model.modelId } : {}),
      ...(level && levels.includes(level) ? { thinkingLevel: level } : {}),
    })
      .then((target) => {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
        navigation.replace("Chat", { ...target, title: promptForStart?.split("\n")[0] ?? "" });
      })
      .catch((reason: unknown) => {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => undefined);
        setError(reason instanceof Error ? reason.message : String(reason));
        setStarting(false);
      });
  };

  // The system photo picker runs out of process and needs no library permission.
  const addPhotos = () => {
    const room = IMAGES_MAX_COUNT - images.length;
    if (room <= 0) {
      setError(`At most ${IMAGES_MAX_COUNT} photos per message.`);
      return;
    }
    ImagePicker.launchImageLibraryAsync({
      mediaTypes: "images",
      allowsMultipleSelection: true,
      selectionLimit: room,
      // 0.6 keeps a phone photo near 1-2 MB, well under the PC's 10 MB per image.
      quality: 0.6,
      base64: true,
    })
      .then((result) => {
        if (result.canceled) return;
        const at = Date.now();
        let next = images;
        for (const [index, asset] of result.assets.entries()) {
          if (!asset.base64) continue;
          const photo: ImageAttachment = {
            id: `phone-${at}-${index}`,
            kind: "image",
            name: photoName(asset.fileName, at, index),
            mimeType: "image/jpeg",
            data: asset.base64,
          };
          const problem = attachmentProblem(next, photo);
          if (problem) {
            setError(problem);
            break;
          }
          next = [...next, photo];
        }
        setImages(next);
      })
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : String(reason)),
      );
  };

  const projectMenu: MenuSection[] = [
    {
      items: projects.map((entry) => ({
        id: `project:${entry.id}`,
        label: entry.name,
        icon: "folder",
        selected: entry.id === project?.id,
        onPress: () => {
          if (entry.id === project?.id) return;
          setPicked(entry.id);
          setModel(undefined);
          setLevel(undefined);
        },
      })),
    },
  ];
  const providers = [...new Set(runtime.models.map((entry) => entry.provider))];
  const modelMenu: MenuSection[] = providers.map((provider) => ({
    title: provider,
    items: runtime.models
      .filter((entry) => entry.provider === provider)
      .map((entry) => ({
        id: `model:${entry.provider}/${entry.modelId}`,
        provider: { providerId: entry.provider, modelId: entry.modelId },
        label: sameModel(entry, runtime.defaultModel) ? `${entry.label} (default)` : entry.label,
        selected: sameModel(entry, shownModel),
        onPress: () => setModel(entry),
      })),
  }));
  const levelMenu: MenuSection[] = [
    {
      items: levels.map((entry) => ({
        id: `level:${entry}`,
        label: LEVEL_LABELS[entry] ?? entry,
        selected: entry === shownLevel,
        onPress: () => setLevel(entry),
      })),
    },
  ];

  const bar = (
    <TopBar
      leading={
        <PressableScale
          accessibilityRole="button"
          hitSlop={4}
          onPress={() => navigation.goBack()}
          style={styles.textButton}
        >
          <Text
            maxFontSizeMultiplier={maxFontScale.chrome}
            style={[text.body, { color: palette.textMuted }]}
          >
            Cancel
          </Text>
        </PressableScale>
      }
      sheet
      title="New chat"
      trailing={
        <PressableScale
          accessibilityLabel="Start chat"
          accessibilityRole="button"
          accessibilityState={{ disabled: !ready, busy: starting }}
          disabled={!ready}
          onPress={start}
          pressedStyle={{ opacity: 0.85 }}
          style={[
            styles.start,
            { backgroundColor: ready ? palette.primaryFill : palette.primaryDisabledFill },
          ]}
        >
          {starting ? <Spinner color={palette.onPrimary} size={11} /> : null}
          <Text
            maxFontSizeMultiplier={maxFontScale.chrome}
            style={[
              text.subheadline,
              styles.semibold,
              { color: ready ? palette.onPrimary : palette.onPrimaryDisabled },
            ]}
          >
            {starting ? "Starting" : "Start"}
          </Text>
        </PressableScale>
      }
    />
  );

  if (state && projects.length === 0) {
    return (
      <View style={[styles.screen, { backgroundColor: palette.background }]}>
        {bar}
        <View style={[styles.flex, styles.center]}>
          <EmptyState
            icon="folder.badge.plus"
            title="No projects on this PC"
            message="Add a project in Pegasus on the PC. It shows up here at once."
          />
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.screen, { backgroundColor: palette.background }]}>
      {bar}
      <KeyboardAwareScrollView
        bottomOffset={spacing.xl}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        style={styles.flex}
      >
        <View
          style={[
            styles.prompt,
            { backgroundColor: palette.surfaceElevated, borderColor: palette.borderDefault },
          ]}
        >
          <TextInput
            maxFontSizeMultiplier={maxFontScale.chrome}
            accessibilityLabel="First message"
            autoFocus
            multiline
            onChangeText={setPrompt}
            placeholder="What should Pegasus do?"
            keyboardAppearance={scheme === "dark" ? "dark" : "light"}
            placeholderTextColor={palette.textSoft}
            style={[
              text.body,
              styles.input,
              {
                lineHeight: scaledLineHeight(text.body.lineHeight, fontScale),
                color: palette.textStrong,
              },
            ]}
            value={prompt}
          />
          {images.length > 0 ? (
            <ScrollView
              contentContainerStyle={styles.photos}
              horizontal
              keyboardShouldPersistTaps="handled"
              showsHorizontalScrollIndicator={false}
            >
              {images.map((image) => (
                <View key={image.id} style={styles.photo}>
                  <Image
                    accessibilityLabel={image.name}
                    source={{ uri: `data:${image.mimeType};base64,${image.data}` }}
                    style={[styles.photoImage, { backgroundColor: palette.surface }]}
                  />
                  <PressableScale
                    accessibilityLabel={`Remove ${image.name}`}
                    accessibilityRole="button"
                    hitSlop={8}
                    onPress={() =>
                      setImages((current) => current.filter((entry) => entry.id !== image.id))
                    }
                    style={[styles.photoRemove, { backgroundColor: palette.primaryFill }]}
                  >
                    <Icon color={palette.onPrimary} name="xmark" size={9} weight="bold" />
                  </PressableScale>
                </View>
              ))}
            </ScrollView>
          ) : null}
          <View style={[styles.promptFoot]}>
            <PressableScale
              accessibilityHint={`Up to ${IMAGES_MAX_COUNT} photos`}
              accessibilityLabel="Add photos"
              accessibilityRole="button"
              hitSlop={6}
              onPress={addPhotos}
              pressedStyle={{ backgroundColor: palette.overlayActive }}
              style={[styles.attach, { borderColor: palette.borderDefault }]}
            >
              <Icon color={palette.textMuted} name="photo.on.rectangle" size={13} />
              <Text
                maxFontSizeMultiplier={maxFontScale.chrome}
                style={[text.footnote, { color: palette.textMuted }]}
              >
                {images.length > 0 ? `${images.length} of ${IMAGES_MAX_COUNT}` : "Photos"}
              </Text>
            </PressableScale>
            <View style={[styles.flex, styles.summaryLine]}>
              {shownModel ? (
                <ProviderIcon
                  color={palette.textSoft}
                  modelId={shownModel.modelId}
                  providerId={shownModel.provider}
                  size={10}
                />
              ) : null}
              <Text
                maxFontSizeMultiplier={maxFontScale.chrome}
                style={[text.caption, styles.shrink, styles.summary, { color: palette.textSoft }]}
              >
                {project?.name ?? "Choose a project"} · {shownModel?.label ?? "Project default"}
              </Text>
            </View>
          </View>
        </View>

        {error ? (
          <View
            accessibilityRole="alert"
            style={[
              styles.error,
              { backgroundColor: palette.dangerTint, borderColor: palette.dangerTintBorder },
            ]}
          >
            <Icon name="exclamationmark.triangle.fill" color={palette.dangerText} size={14} />
            <Text
              maxFontSizeMultiplier={maxFontScale.chrome}
              style={[text.footnote, styles.flex, { color: palette.dangerText }]}
            >
              {error}
            </Text>
          </View>
        ) : null}

        <ListGroup
          footer={
            shownPlace === "worktree"
              ? "Pegasus makes a new git branch and folder for this chat, so its changes stay apart from your work."
              : "Runs in the project's own folder, next to your other chats."
          }
          title="Where"
        >
          <ListRow
            detail={project?.name ?? "Choose a project"}
            label="Project"
            leading={<Icon name="folder" color={palette.textMuted} />}
            menu={projectMenu}
            menuTitle="Project"
          />
          <View style={[styles.place]}>
            <View style={styles.placeLabel}>
              <Icon name="arrow.triangle.branch" color={palette.textMuted} />
              <Text
                maxFontSizeMultiplier={maxFontScale.chrome}
                style={[text.body, { color: palette.text }]}
              >
                Run in
              </Text>
            </View>
            <View style={styles.flex}>
              <SegmentedControl onChange={setPlace} options={placeOptions} value={shownPlace} />
            </View>
          </View>
        </ListGroup>

        <ListGroup
          footer={
            // Models load per project; with none chosen there is nothing to wait for.
            !project
              ? "Choose a project to pick its model."
              : runtime.loaded
                ? "Model and effort apply to this chat only."
                : "Loading models… The project's default is used if you start now."
          }
          title="Run with"
        >
          {runtime.loaded && runtime.models.length > 0 ? (
            <ListRow
              detail={shownModel?.label ?? "Project default"}
              label="Model"
              leading={
                shownModel ? (
                  <ProviderIcon
                    color={palette.textMuted}
                    modelId={shownModel.modelId}
                    providerId={shownModel.provider}
                  />
                ) : (
                  <Icon name="cpu" color={palette.textMuted} />
                )
              }
              menu={modelMenu}
              menuTitle="Model"
            />
          ) : (
            <ListRow
              detail={
                !project ? "Choose a project" : runtime.loaded ? "Project default" : "Loading…"
              }
              disabled
              label="Model"
              leading={<Icon name="cpu" color={palette.textMuted} />}
            />
          )}
          <ListRow
            detail={shownLevel ? (LEVEL_LABELS[shownLevel] ?? shownLevel) : "Model default"}
            label="Effort"
            leading={<Icon name="brain" color={palette.textMuted} />}
            menu={levelMenu}
            menuTitle="Effort"
          />
        </ListGroup>
      </KeyboardAwareScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  flex: { flex: 1, minWidth: 0 },
  center: { justifyContent: "center" },
  semibold: { fontWeight: weight.semibold },
  content: { padding: spacing.md, paddingBottom: spacing.xxl, gap: spacing.lg },
  textButton: { minHeight: hitSize.min, justifyContent: "center", paddingHorizontal: spacing.sm },
  start: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm2,
    minHeight: hitSize.min - 4,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.pill,
  },
  prompt: {
    borderRadius: radius.composer,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    gap: spacing.sm,
  },
  input: { minHeight: 84, textAlignVertical: "top", paddingTop: 0 },
  photos: { gap: spacing.sm, paddingTop: spacing.xs, paddingRight: spacing.sm },
  photo: { width: 64, height: 64 },
  photoImage: { width: 64, height: 64, borderRadius: radius.md },
  photoRemove: {
    position: "absolute",
    top: -6,
    right: -6,
    width: 20,
    height: 20,
    borderRadius: radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  promptFoot: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  attach: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm2,
    minHeight: hitSize.compact,
    paddingHorizontal: spacing.md,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  summary: { textAlign: "right" },
  summaryLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: spacing.xs,
  },
  shrink: { flexShrink: 1 },
  // A ListRow's 24 pt icon column and 16 pt inset, so it lines up with the Project row above.
  place: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: hitSize.min,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  placeLabel: { flexDirection: "row", alignItems: "center", gap: spacing.md },
  error: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
