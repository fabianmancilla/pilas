/** Sistema de diseño v0 (docs/DESIGN.md): lo que usan las pantallas. */
export { Icon, EdgeIcon, type IconName } from "./icons";
export { Button, IconButton, PopMenu, SplitButton, type ButtonVariant, type MenuOption } from "./Button";
export { Select, SelectMany, type SelectOption } from "./Select";
export { DateField } from "./DateField";
export { Fold } from "./Fold";
export { AgentFigure } from "./AgentFigure";
export { Counter, Filo, FILO_OF, StateBadge, StateIcon, Tag, type FiloState, type StateTone, type TaskState } from "./Badge";
export { EdgeHandle } from "./EdgeHandle";
export { ThemeButton } from "./ThemeButton";
export { closeOverlay, getPanels, isPanelOpen, panelClasses, setPanel, togglePanel, usePanels, type PanelId } from "./panels";
export { collapse, EASE_IN, EASE_OUT, reducedMotion, replay, useBump, useFlip, useFogOut, useGrow, useMarker } from "./motion";
export { dismissToast, notify, ToastHost, undoLast } from "./toast";
export { installTooltips } from "./tooltip";
export { rovingKeys, tabStop } from "./roving";
export { Segmented, ViewBody, ViewPanel, ViewSection, ViewTabs, type SegmentedOption, type ViewTab } from "./View";
