declare module "html2pdf.js/dist/html2pdf.min.js" {
  type Html2PdfWorker = {
    set(options: Record<string, unknown>): Html2PdfWorker;
    from(source: HTMLElement): Html2PdfWorker;
    outputPdf(type: "blob"): Promise<Blob>;
    output(type: "blob"): Promise<Blob>;
  };
  const html2pdf: () => Html2PdfWorker;
  export default html2pdf;
}
