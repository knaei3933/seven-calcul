export type QuoteOverflowResult = {
  ratio: number;
  measuredHeight: number;
  measuredWidth: number;
  hasSheet: boolean;
  hasFit: boolean;
  bottomOverflow: boolean;
  rightOverflow: boolean;
};

type QuoteOverflowBudget = {
  budgetHeightPx: number;
  budgetWidthPx?: number;
};

export function measureQuoteOverflowInPage({ budgetHeightPx, budgetWidthPx = Number.POSITIVE_INFINITY }: QuoteOverflowBudget): QuoteOverflowResult {
  return measureQuoteOverflow(budgetHeightPx, budgetWidthPx, document);
}

export function measureQuoteOverflow(
  budgetHeightPx: number,
  budgetWidthPx = Number.POSITIVE_INFINITY,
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
    };
  }

  const bounds = sheet.getBoundingClientRect();
  const tolerance = 0.75;
  let measuredHeight = 0;
  let measuredWidth = 0;
  let bottomOverflow = false;
  let rightOverflow = false;

  for (const node of Array.from(fit.querySelectorAll("*"))) {
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    measuredHeight = Math.max(measuredHeight, rect.bottom - bounds.top);
    measuredWidth = Math.max(measuredWidth, rect.right - bounds.left);
    bottomOverflow ||= rect.bottom > bounds.bottom + tolerance;
    rightOverflow ||= rect.right > bounds.right + tolerance;
  }

  return {
    ratio: Math.max(measuredHeight / budgetHeightPx, measuredWidth / budgetWidthPx),
    measuredHeight,
    measuredWidth,
    hasSheet: true,
    hasFit: true,
    bottomOverflow,
    rightOverflow,
  };
}
