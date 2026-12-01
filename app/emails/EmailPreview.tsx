import { BlockStack, Text } from "@shopify/polaris";
import { translate, type Locale } from "../i18n";

export type EmailPreviewData = {
  html: string;
  subject: string;
  buttonUrl: string;
};

export function EmailPreview({
  locale,
  preview,
  description,
  height = 720,
}: {
  locale: Locale;
  preview: EmailPreviewData;
  description: string;
  height?: number | string;
}) {
  const t = translate(locale);
  return (
    <BlockStack gap="300">
      <Text as="p" tone="subdued" variant="bodySm">
        {description}
      </Text>
      <Text as="p" breakWord>
        {t("templatePreviewSubject", { subject: preview.subject })}
      </Text>
      <Text as="p" breakWord>
        {t("templatePreviewUrl", { url: preview.buttonUrl })}
      </Text>
      <iframe
        title={t("templatePreviewTitle")}
        sandbox=""
        srcDoc={preview.html}
        style={{
          display: "block",
          width: "100%",
          height,
          border: "1px solid #e3e3e3",
          borderRadius: 12,
        }}
      />
    </BlockStack>
  );
}
