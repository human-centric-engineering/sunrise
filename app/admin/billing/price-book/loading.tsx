/**
 * The price list page loading (§144 t-1223): a heading, a card and a table
 * in outline, shaped as the versions and the editor are.
 */
export default function PriceBookLoading() {
  return (
    <div className="space-y-6" aria-busy="true">
      <div className="space-y-2">
        <div className="bg-muted h-8 w-40 animate-pulse rounded" />
        <div className="bg-muted h-4 w-80 max-w-full animate-pulse rounded" />
      </div>
      <div className="bg-muted h-24 w-full animate-pulse rounded-lg" />
      <div className="space-y-2 rounded-lg border p-4">
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className="bg-muted h-6 w-full animate-pulse rounded" />
        ))}
      </div>
    </div>
  );
}
