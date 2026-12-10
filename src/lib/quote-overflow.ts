export type QuoteOverflowResult = {
  ratio: number;
  measuredHeight: number;
  measuredWidth: number;
  hasSheet: boolean;
  hasFit: boolean;
  bottomOverflow: boolean;
  rightOverflow: boolean;
  priceBoxOverflow: boolean;
  sectionOverlap: boolean;
};

type QuoteOverflowBudget = {
  budgetHeightPx: number;
  budgetWidthPx?: number;
};

export function measureQuoteOverflow(
  budgetHeightPx: number,
  budgetWidthPx?: number,
  root: ParentNode = document,
): QuoteOverflowResult {
  return measureQuoteOverflowInPage({ budgetHeightPx, budgetWidthPx }, root);
}

// The PDF renderer serializes this function and runs it in the page.
export function measureQuoteOverflowInPage(
  { budgetHeightPx, budgetWidthPx = Number.POSITIVE_INFINITY }: QuoteOverflowBudget,
  root: ParentNode = document,
): QuoteOverflowResult {
  const fit = root.querySelector<HTMLElement>(".quote-a4-fit");
  const sheet = root.querySelector<HTMLElement>(".a4-sheet");
  if (!fit || !sheet) {
    return {
      ratio: Number.POSITIVE_INFINITY,
      measuredHeight: 0,
      measuredWidth: 0,
      hasSheet: Boolean(sheet),
      hasFit: Boolean(fit),
      bottomOverflow: false,
      rightOverflow: false,
      priceBoxOverflow: false,
      sectionOverlap: false,
    };
  }

  const bounds = sheet.getBoundingClientRect();
  const tolerance = 2;
  let measuredHeight = 0;
  let measuredWidth = 0;
  let bottomOverflow = false;
  let rightOverflow = false;
  let priceBoxOverflow = false;
  let sectionOverlap = false;

  for (const node of Array.from(fit.querySelectorAll("*"))) {
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    measuredHeight = Math.max(measuredHeight, rect.bottom - bounds.top);
    measuredWidth = Math.max(measuredWidth, rect.right - bounds.left);
    bottomOverflow ||= rect.bottom > bounds.bottom + tolerance;
    rightOverflow ||= rect.right > bounds.right + tolerance;
  }

  for (const card of Array.from(fit.querySelectorAll<HTMLElement>(".price-card"))) {
    const cardBounds = card.getBoundingClientRect();
    for (const node of Array.from(card.querySelectorAll("*"))) {
      const rect = node.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      priceBoxOverflow ||= rect.bottom > cardBounds.bottom + tolerance
        || rect.right > cardBounds.right + tolerance
        || rect.top < cardBounds.top - tolerance
        || rect.left < cardBounds.left - tolerance;
    }
  }

  const cards = fit.querySelector<HTMLElement>(".price-highlight");
  const table = fit.querySelector<HTMLElement>(".quote-table");
  if (cards && table) sectionOverlap = cards.getBoundingClientRect().bottom > table.getBoundingClientRect().top + tolerance;

  return {
    ratio: Math.max(
      measuredHeight / budgetHeightPx,
      measuredWidth / budgetWidthPx,
      priceBoxOverflow ? 1.01 : 0,
      sectionOverlap ? 1.01 : 0,
    ),
    measuredHeight,
    measuredWidth,
    hasSheet: true,
    hasFit: true,
    bottomOverflow,
    rightOverflow,
    priceBoxOverflow,
    sectionOverlap,
  };
}
