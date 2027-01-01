/** Sistema de diseño v0 (docs/DESIGN.md): lo que usan las pantallas. */
export { Icon, EdgeIcon, type IconName } from "./icons";
export { Button, IconButton, PopMenu, SplitButton, type ButtonVariant, type MenuOption } from "./Button";
export { Select, SelectMany, type SelectOption } from "./Select";
export { Empty, cantRead, useRetry } from "./Empty";
export { Choices, SettingRow, Switch } from "./Setting";
export { DateField } from "./DateField";
export { Fold } from "./Fold";
export { Dialog, useModal } from "./Dialog";
export { AgentFigure } from "./AgentFigure";
export { Counter, Filo, FILO_OF, StateBadge, StateIcon, Tag, type FiloState, type StateTone, type TaskState } from "./Badge";
export { EdgeHandle } from "./EdgeHandle";
export { ThemeButton } from "./ThemeButton";
export { closeOverlay, getPanels, isPanelOpen, panelClasses, setPanel, togglePanel, usePanels, type PanelId } from "./panels";
export { ease, glide, landFrom, leaves, ms, reducedMotion, reflow, refuse, replay, useBump, useFlip, useLeave, useGrow, useMarker } from "./motion";
export { dismissToast, notify, ToastHost, undoLast } from "./toast";
export { installTooltips } from "./tooltip";
export { rovingKeys, tabStop } from "./roving";
export { Segmented, ViewBody, ViewPanel, ViewSection, ViewTabs, type SegmentedOption, type ViewTab } from "./View";
