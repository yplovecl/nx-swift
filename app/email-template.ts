import type { NotificationProduct } from "./emails/NewProductNotification";
import { translate, type Locale } from "./i18n";

export const EMAIL_SUBJECT_LIMIT = 150;
export const EMAIL_BUTTON_LABEL_LIMIT = 60;
export const EMAIL_BUTTON_URL_LIMIT = 2048;

export function normalizeWebUrl(value: string) {
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username ||
      url.password
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

type EmailTemplateFields = {
  subject: string;
  buttonLabel: string;
  buttonUrl: string;
};

export function notificationEmail({
  locale,
  shopName,
  storefrontUrl,
  brandIconUrl,
  products,
  template,
}: {
  locale: Locale;
  shopName: string;
  storefrontUrl: string;
  brandIconUrl?: string;
  products: NotificationProduct[];
  template: EmailTemplateFields | null;
}) {
  const t = translate(locale);
  const customSubject = template?.subject.trim();
  const product = products.length === 1 ? products[0] : undefined;
  const subject =
    customSubject ||
    (product
      ? t("emailSubject", { title: product.title })
      : t("emailSubjectMany", { shop: shopName }));

  return {
    subject,
    props: {
      lang: locale === "zh" ? "zh-CN" : "en",
      shopName,
      brandIconUrl,
      newArrivals: t("emailNewArrivals"),
      greeting: t("emailGreeting"),
      heading: customSubject || t("emailHeading"),
      intro: t("emailIntro"),
      products,
      buttonLabel: template?.buttonLabel.trim() || t("emailBrowseAll"),
      buttonUrl:
        normalizeWebUrl(template?.buttonUrl.trim() ?? "") ??
        new URL("/collections/all", storefrontUrl).toString(),
      footer: t("emailFooter", { shop: shopName }),
      unsubscribeLabel: t("emailUnsubscribe"),
    },
  };
}
