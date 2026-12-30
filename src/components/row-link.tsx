import Link from "next/link";

/**
 * A list row that opens its edit page, or just sits there.
 *
 * Someone who can only view a shared vehicle has no edit pages, so their rows
 * shouldn't be links to "not found". Pass `enabled={false}` for them and the
 * row renders the same, without being tappable.
 */
export function RowLink({
  href,
  enabled,
  className,
  children,
}: {
  href: string;
  enabled: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  if (!enabled) return <div className={className}>{children}</div>;
  return (
    <Link href={href} className={className}>
      {children}
    </Link>
  );
}
