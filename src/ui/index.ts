/** Sistema de diseño v0 (docs/DESIGN.md): lo que usan las pantallas. */
export { Icon, EdgeIcon, type IconName } from "./icons";
export { Button, IconButton, PopMenu, SplitButton, type ButtonVariant, type MenuOption } from "./Button";
export { Select, type SelectOption } from "./Select";
export { Counter, StateBadge, StateIcon, Tag, type StateTone, type TaskState } from "./Badge";
export { EdgeHandle } from "./EdgeHandle";
export { closeOverlay, getPanels, isPanelOpen, panelClasses, setPanel, togglePanel, usePanels, type PanelId } from "./panels";
export { collapse, EASE_IN, EASE_OUT, reducedMotion, replay, useBump, useFlip } from "./motion";
export { dismissToast, notify, ToastHost, undoLast } from "./toast";
export { installTooltips } from "./tooltip";
export { rovingKeys, tabStop } from "./roving";
export { Segmented, ViewBody, ViewPanel, ViewSection, ViewTabs, type SegmentedOption, type ViewTab } from "./View";
