import { Image, useWindowDimensions, type ImageSourcePropType } from "react-native";
import { maxFontScale } from "../theme";
import { Icon } from "./Icon";
import { providerMark, type ProviderMark } from "./provider-mark";

const MARKS: Record<ProviderMark, ImageSourcePropType> = {
  claude: require("../../assets/providers/claude.png"),
  openai: require("../../assets/providers/openai.png"),
  gemini: require("../../assets/providers/gemini.png"),
  deepseek: require("../../assets/providers/deepseek.png"),
  zai: require("../../assets/providers/zai.png"),
  openscale: require("../../assets/providers/openscale.png"),
};

/**
 * The desktop's ProviderIcon: the brand mark for Claude, OpenAI, Gemini, DeepSeek, Z.ai and
 * OpenScale routes (white PNGs tinted like an SF Symbol), else the generic model glyph. Decorative;
 * the model name next to it is the label. Grows with text size up to the chrome cap, like Icon.
 */
export function ProviderIcon({
  providerId,
  modelId,
  color,
  size = 16,
}: {
  readonly providerId: string;
  readonly modelId?: string | undefined;
  readonly color: string;
  readonly size?: number;
}) {
  const { fontScale } = useWindowDimensions();
  const mark = providerMark(providerId, modelId);
  if (!mark) return <Icon color={color} name="cpu" size={size} />;
  const scaled = Math.round(size * Math.min(Math.max(fontScale, 1), maxFontScale.chrome));
  return (
    <Image
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      source={MARKS[mark]}
      style={{ width: scaled, height: scaled }}
      tintColor={color}
    />
  );
}
