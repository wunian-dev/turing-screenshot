export function Notice({
  notice,
}: {
  notice: { text: string; kind: "info" | "ok" | "err" };
}) {
  return (
    <div className={`notice notice-${notice.kind}`} role="status">
      {notice.text}
    </div>
  );
}
