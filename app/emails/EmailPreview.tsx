import type { ReactNode } from "react";
import { BlockStack, Card, Text } from "@shopify/polaris";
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
  children,
}: {
  locale: Locale;
  preview: EmailPreviewData;
  description: string;
  children?: ReactNode;
}) {
  const t = translate(locale);
  return (
    <Card>
      <BlockStack gap="300">
        <Text as="h2" variant="headingMd">
          {t("templatePreviewTitle")}
        </Text>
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
            height: 720,
            border: "1px solid #e3e3e3",
            borderRadius: 12,
          }}
        />
        {children}
      </BlockStack>
    </Card>
  );
}
