export interface DialogAction {
  label: string;
  kind: "primary" | "default" | "ghost";
  onClick: () => void;
}

export function ConfirmDialog({
  title,
  message,
  actions,
}: {
  title: string;
  message: string;
  actions: DialogAction[];
}) {
  return (
    <div
      className="dialog-mask"
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="dialog-card">
        <div className="dialog-title">{title}</div>
        <div className="dialog-msg">{message}</div>
        <div className="dialog-actions">
          {actions.map((a) => (
            <button
              key={a.label}
              type="button"
              className={`dialog-btn dialog-${a.kind}`}
              onClick={a.onClick}
            >
              {a.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
