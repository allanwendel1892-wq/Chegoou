// services/printService.ts
// A impressão automática (comanda e etiqueta) é feita pelo agente de impressão (.exe),
// que lê os pedidos no banco. Aqui fica só a impressão manual pela janela do navegador.

/** Impressão pela janela do navegador (impressora padrão do aparelho). */
export const printViaBrowser = (html: string) => {
    const iframe = document.createElement('iframe');
    iframe.style.display = 'none';
    document.body.appendChild(iframe);
    const doc = iframe.contentWindow?.document;
    if (!doc) { iframe.remove(); return; }
    doc.write(html);
    doc.close();
    setTimeout(() => {
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print();
        setTimeout(() => iframe.remove(), 2000);
    }, 500);
};

/** Mantido com este nome para quem já usa (ex.: conta da mesa no Salão). */
export const printOnCashier = (html: string) => printViaBrowser(html);
