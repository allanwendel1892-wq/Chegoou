import { Company, Order } from '../types';

const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');

const waitForImages = (doc: Document, timeoutMs = 4000): Promise<void> => {
  const images = Array.from(doc.images);
  if (images.length === 0) return Promise.resolve();

  const imagePromises = images.map(
    (img) =>
      new Promise<void>((resolve) => {
        const finish = () => {
          if (typeof img.decode === 'function') {
            img.decode().then(resolve).catch(resolve);
          } else {
            resolve();
          }
        };

        if (img.complete) {
          finish();
          return;
        }

        img.onload = finish;
        img.onerror = () => resolve();
      })
  );

  const timeoutPromise = new Promise<void>((resolve) => {
    setTimeout(resolve, timeoutMs);
  });

  return Promise.race([Promise.all(imagePromises).then(() => {}), timeoutPromise]);
};

export const printOrderLabel = async (company: Company, order: Order): Promise<void> => {
  const customerName = escapeHtml((order.customerName || 'CLIENTE').trim().toUpperCase());
  const slogan = escapeHtml(
    (company.description || 'A qualidade que você espera. Com o carinho que você merece!!').trim()
  );
  const logoUrl = (company.logo || '').trim();

  const logoHtml = logoUrl
    ? `
      <div class="logo-wrapper">
        <img
          src="${escapeHtml(logoUrl)}"
          alt="${escapeHtml(company.name || 'Logo')}"
          onerror="this.parentElement.style.display='none'"
        />
      </div>
    `
    : '';

  const htmlContent = `
    <!DOCTYPE html>
    <html lang="pt-BR">
      <head>
        <meta charset="UTF-8" />
        <title>Etiqueta #${escapeHtml(order.id.slice(-4))}</title>
        <style>
          * {
            box-sizing: border-box;
          }
          body {
            font-family: Arial, Helvetica, sans-serif;
            width: 80mm;
            margin: 0;
            padding: 12px 10px;
            color: #000000;
            text-align: center;
          }
          .subtitle {
            font-size: 13px;
            letter-spacing: 3px;
            text-transform: uppercase;
            margin: 0 0 6px 0;
          }
          .customer-name {
            font-size: 30px;
            font-weight: 900;
            line-height: 1.1;
            margin: 0 0 12px 0;
            word-break: break-word;
          }
          .slogan {
            font-size: 15px;
            font-weight: 800;
            line-height: 1.3;
            margin: 0 auto 14px auto;
            max-width: 92%;
          }
          .logo-wrapper {
            width: 110px;
            height: 110px;
            border-radius: 50%;
            border: 2px solid #000000;
            margin: 0 auto 14px auto;
            overflow: hidden;
            display: flex;
            align-items: center;
            justify-content: center;
          }
          .logo-wrapper img {
            width: 100%;
            height: 100%;
            object-fit: cover;
            display: block;
          }
          .divider {
            border: 0;
            border-top: 2px solid #000000;
            margin: 10px 0 12px 0;
          }
          .footer {
            font-size: 13px;
            font-weight: 800;
            margin: 0;
          }
          @media print {
            @page {
              margin: 0;
              size: 80mm auto;
            }
            body {
              margin: 0;
              padding: 8px 6px;
            }
          }
        </style>
      </head>
      <body>
        <p class="subtitle">PREPARADO PARA</p>
        <h1 class="customer-name">${customerName}</h1>
        <p class="slogan">${slogan}</p>
        ${logoHtml}
        <hr class="divider" />
        <p class="footer">Obrigado por escolher a gente &#9829;</p>
      </body>
    </html>
  `;

  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  document.body.appendChild(iframe);

  const iframeWin = iframe.contentWindow;
  const iframeDoc = iframeWin?.document;

  if (!iframeWin || !iframeDoc) {
    document.body.removeChild(iframe);
    return;
  }

  iframeDoc.open();
  iframeDoc.write(htmlContent);
  iframeDoc.close();

  // Aguarda a imagem online terminar de baixar e decodificar antes de abrir a impressão
  await waitForImages(iframeDoc);

  const cleanup = () => {
    if (iframe.parentNode) {
      iframe.parentNode.removeChild(iframe);
    }
  };

  iframeWin.onafterprint = cleanup;
  // Fallback caso o navegador não dispare afterprint
  setTimeout(cleanup, 60_000);

  iframeWin.focus();
  iframeWin.print();
};
