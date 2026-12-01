import { render } from "@react-email/render";
import { useEffect, useRef, useState, type DragEvent } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { useFetcher, useLoaderData, useLocation, useNavigate, type ShouldRevalidateFunction } from "@remix-run/react";
import {
  Banner,
  BlockStack,
  Button,
  Card,
  InlineStack,
  Modal,
  Page,
  Select,
  Text,
  TextField,
  Thumbnail,
} from "@shopify/polaris";
import { TitleBar } from "@shopify/app-bridge-react";
import { EmailPreview, type EmailPreviewData } from "../emails/EmailPreview";
import { NewProductNotification } from "../emails/NewProductNotification";
import db from "../db.server";
import { notificationSender } from "../domain.server";
import {
  makeNotificationProducts,
  NOTIFY_PRODUCTS_QUERY,
  type NotifyNodesQuery,
  type RequestedItem,
} from "../email-products.server";
import { normalizeWebUrl, notificationEmail } from "../email-template";
import { localeFromRequest, translate, type Locale } from "../i18n";
import { recordDeliveries, releaseMails, reserveMails, shopQuota } from "../quota.server";
import { getResend } from "../resend.server";
import { authenticate } from "../shopify.server";
import { unsubscribeUrl } from "../unsubscribe.server";

/** Resend `batch.send` accepts at most 100 emails per request. */
const BATCH_SIZE = 100;
/** Enough for one email without making the message unwieldy. */
const MAX_PRODUCTS = 20;
/** One id per click. A small counter repeats after refresh and collides for 24 hours. */
const RUN_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type VariantNode = {
  id: string;
  title: string;
  image: { url: string } | null;
};

const EMPTY_VARIANTS: readonly VariantNode[] = [];

type ProductNode = {
  id: string;
  title: string;
  handle: string;
  featuredImage: { url: string } | null;
  variants: { nodes: VariantNode[] };
};

type ProductsQuery = {
  data?: {
    products?: { nodes: ProductNode[] };
  };
  errors?: { message: string }[];
};

type NotifyResult = {
  ok: boolean;
  sent: number;
  failed: number;
  done: boolean;
  afterId: number;
  nextAfterId: number;
  runId: string;
  message: string;
};

type NotifyPreviewResult = {
  selection: string;
  locale: Locale;
  preview: EmailPreviewData | null;
  message: string;
};

export const shouldRevalidate: ShouldRevalidateFunction = ({ actionResult, defaultShouldRevalidate }) =>
  actionResult && typeof actionResult === "object" && "preview" in actionResult
    ? false
    : defaultShouldRevalidate;

function handleProductAccessError(
  error: unknown,
  session: { shop: string; scope?: string; isOnline: boolean; expires?: Date },
) {
  const context = {
    shop: session.shop,
    cachedReadProducts: session.scope?.split(",").includes("read_products") ?? null,
    onlineSession: session.isOnline,
    sessionHasExpiry: Boolean(session.expires),
  };
  if (error instanceof Response && error.status === 403) {
    console.warn("Shopify product query denied", { ...context, status: 403 });
    return "notifyProductForbidden" as const;
  }

  if (error instanceof Error && "body" in error) {
    const body = error.body as {
      errors?: { graphQLErrors?: { extensions?: { code?: string } }[] };
    } | null;
    const errors = body?.errors?.graphQLErrors;
    if (Array.isArray(errors) && errors.some((item) => item.extensions?.code === "ACCESS_DENIED")) {
      console.warn("Shopify product query denied", { ...context, code: "ACCESS_DENIED" });
      return "notifyProductAccessDenied" as const;
    }
  }

  throw error;
}

function errorText(error: unknown) {
  if (error instanceof Error && error.message) return error.message;
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message;
  }
  return "";
}

function readRunId(value: FormDataEntryValue | null) {
  const runId = typeof value === "string" ? value.trim().toLowerCase() : "";
  return RUN_ID_RE.test(runId) ? runId : "";
}

function rejected(message: string, runId = ""): NotifyResult {
  return {
    ok: false,
    sent: 0,
    failed: 0,
    done: true,
    afterId: 0,
    nextAfterId: 0,
    runId,
    message,
  };
}

function itemKey(item: { productId: string; variantId: string }) {
  return `${item.productId}\n${item.variantId}`;
}

function moveItem<T>(items: T[], from: number, to: number) {
  if (
    from === to ||
    from < 0 ||
    to < 0 ||
    from >= items.length ||
    to >= items.length
  ) {
    return items;
  }
  const next = items.slice();
  const [moved] = next.splice(from, 1);
  if (moved === undefined) return items;
  next.splice(to, 0, moved);
  return next;
}

function readItems(
  value: FormDataEntryValue | null,
): { items: RequestedItem[] } | { error: "select" | "tooMany" } {
  if (typeof value !== "string" || value.length === 0 || value.length > 20000) {
    return { error: "select" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { error: "select" };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return { error: "select" };
  if (parsed.length > MAX_PRODUCTS) return { error: "tooMany" };

  const items: RequestedItem[] = [];
  const seen = new Set<string>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") return { error: "select" };
    const productId =
      "productId" in entry && typeof entry.productId === "string"
        ? entry.productId
        : "";
    const variantId =
      "variantId" in entry && typeof entry.variantId === "string"
        ? entry.variantId
        : "";
    if (!productId.startsWith("gid://shopify/Product/")) return { error: "select" };
    if (variantId && !variantId.startsWith("gid://shopify/ProductVariant/")) {
      return { error: "select" };
    }
    const key = itemKey({ productId, variantId });
    if (seen.has(key)) return { error: "select" };
    seen.add(key);
    items.push({ productId, variantId });
  }
  return { items };
}

function productQuery(raw: string | null) {
  const term = (raw ?? "").trim().slice(0, 80).replace(/["\\]/g, "");
  if (!term) return { query: "status:active", sortKey: "UPDATED_AT", reverse: true, term: "" };
  return {
    query: `status:active title:*${term}*`,
    sortKey: "TITLE",
    reverse: false,
    term,
  };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const locale = await localeFromRequest(request);
  const t = translate(locale);
  const search = productQuery(new URL(request.url).searchParams.get("q"));
  const [subscriberCount, sender, quota] = await Promise.all([
    db.subscriber.count({ where: { shop: session.shop } }),
    notificationSender(session.shop),
    shopQuota(session.shop),
  ]);

  const response = await admin.graphql(
    `#graphql
      query NotifyProductList($query: String!, $sortKey: ProductSortKeys!, $reverse: Boolean!) {
        products(first: 50, sortKey: $sortKey, reverse: $reverse, query: $query) {
          nodes {
            id
            title
            handle
            featuredImage {
              url
            }
            variants(first: 100) {
              nodes {
                id
                title
                image {
                  url
                }
              }
            }
          }
        }
      }`,
    {
      variables: {
        query: search.query,
        sortKey: search.sortKey,
        reverse: search.reverse,
      },
    },
  ).catch((error: unknown) => handleProductAccessError(error, session));
  const payload = typeof response === "string" ? null : (await response.json()) as ProductsQuery;
  const apiKeyConfigured = Boolean(process.env.RESEND_API_KEY);
  const blockMessage = !apiKeyConfigured
    ? t("notifyNoKey")
    : sender.from === null
      ? t(sender.domain.status === "verified" ? "notifyNoSender" : "notifyDomainPending", {
          domain: sender.domain.name,
        })
      : quota.remaining <= 0
        ? t("notifyNoQuota")
        : "";

  return {
    locale,
    query: search.term,
    title: t("notifyTitle"),
    subtitle: t("notifySubtitle", { count: subscriberCount }),
    products: payload?.data?.products?.nodes ?? [],
    subscriberCount,
    quotaLine: t("notifyRemaining", { remaining: quota.remaining, total: quota.total }),
    apiKeyConfigured,
    canSend: typeof response !== "string" && blockMessage === "",
    fromLabel: sender.from ?? "",
    blockMessage,
    error: typeof response === "string"
      ? t(response)
      : payload?.errors?.map((item) => item.message).join("; ") ?? null,
    searchLabel: t("notifySearch"),
    searchButton: t("notifySearchButton"),
    pickLabel: t("notifyPick"),
    variantLabel: t("notifyVariant"),
    noVariantLabel: t("notifyNoVariant"),
    noneLabel: t("notifyNone"),
    sendLabel: t("notifySend"),
    hint: t("notifyHint"),
  };
};

export const action = async ({
  request,
}: ActionFunctionArgs): Promise<NotifyResult | NotifyPreviewResult> => {
  const { admin, session } = await authenticate.admin(request);
  const locale = await localeFromRequest(request);
  const t = translate(locale);
  const formData = await request.formData();
  const isPreview = formData.get("intent") === "preview";
  const rawItems = formData.get("items");
  const previewSelection = typeof rawItems === "string" && rawItems.length <= 20000 ? rawItems : "";
  const previewResult = (preview: EmailPreviewData | null, message = ""): NotifyPreviewResult => ({
    selection: previewSelection,
    locale,
    preview,
    message,
  });
  const afterRaw = Number(formData.get("afterId") || 0);
  const afterId = Number.isFinite(afterRaw) && afterRaw > 0 ? afterRaw : 0;
  const runId = readRunId(formData.get("runId"));
  if (!isPreview && !runId) return rejected(t("notifySendFailed"));
  const reject = (message: string) => isPreview ? previewResult(null, message) : rejected(message, runId);
  const requested = readItems(rawItems);
  if ("error" in requested) {
    return reject(
      requested.error === "tooMany"
        ? t("notifyTooMany", { count: MAX_PRODUCTS })
        : t("notifySelectProduct"),
    );
  }

  const ids = [
    ...new Set(
      requested.items.flatMap((item) =>
        item.variantId ? [item.productId, item.variantId] : [item.productId],
      ),
    ),
  ];
  const response = await admin.graphql(
    NOTIFY_PRODUCTS_QUERY,
    { variables: { ids } },
  ).catch((error: unknown) => handleProductAccessError(error, session));
  if (typeof response === "string") return reject(t(response));
  const payload = (await response.json()) as NotifyNodesQuery;

  if (payload.errors?.length) {
    return reject(payload.errors.map((item) => item.message).join("; "));
  }

  const selection = makeNotificationProducts(payload.data?.nodes ?? [], requested.items, session.shop, locale);
  if ("error" in selection) return reject(t(selection.error));

  const template = await db.shopEmailTemplate.findUnique({ where: { shop: session.shop } });
  const shopName = payload.data?.shop?.name || session.shop;
  const storefrontUrl = normalizeWebUrl(payload.data?.shop?.primaryDomain?.url ?? "") ?? `https://${session.shop}`;
  const appUrl = normalizeWebUrl(process.env.SHOPIFY_APP_URL ?? "");
  const { subject, props: emailProps } = notificationEmail({
    locale,
    shopName,
    storefrontUrl,
    // PNG of the Shopify Polaris NotificationIcon for email clients without SVG support.
    brandIconUrl: appUrl ? new URL("/email-notification.png", appUrl).toString() : undefined,
    products: selection.products,
    template,
  });

  if (isPreview) {
    try {
      const html = await render(<NewProductNotification {...emailProps} unsubscribeUrl="" previewOnly />);
      return previewResult({ html, subject, buttonUrl: emailProps.buttonUrl });
    } catch (error) {
      console.error("Could not render notification preview", error instanceof Error ? error.name : "unknown");
      return previewResult(null, t("notifyPreviewFailed"));
    }
  }

  const resend = getResend();
  if (!resend) return rejected(t("notifyNoKey"), runId);

  const sender = await notificationSender(session.shop);
  if (sender.from === null) {
    const key = sender.domain.status === "verified" ? "notifyNoSender" : "notifyDomainPending";
    return rejected(t(key, { domain: sender.domain.name }), runId);
  }
  const from = sender.from;

  const subscribers: { id: number; email: string }[] = await db.subscriber.findMany({
    where: { shop: session.shop, id: { gt: afterId } },
    select: { id: true, email: true },
    orderBy: { id: "asc" },
    take: BATCH_SIZE,
  });

  if (subscribers.length === 0) {
    return afterId === 0
      ? rejected(t("notifyNoSubscribers"), runId)
      : {
          ok: true,
          sent: 0,
          failed: 0,
          done: true,
          afterId,
          nextAfterId: afterId,
          runId,
          message: "",
        };
  }

  const reserved = await reserveMails(session.shop, subscribers.length);
  if (reserved <= 0) {
    return {
      ok: afterId > 0,
      sent: 0,
      failed: 0,
      done: true,
      afterId,
      nextAfterId: afterId,
      runId,
      message: t("notifyNoQuota"),
    };
  }
  const batch = subscribers.slice(0, reserved);
  const limited = reserved < subscribers.length;

  let sent = 0;
  let failed = 0;
  let message: string;

  try {
    const emails = await Promise.all(
      batch.map(async (subscriber) => ({
        from,
        to: subscriber.email,
        subject,
        html: await render(
          <NewProductNotification
            {...emailProps}
            unsubscribeUrl={unsubscribeUrl(session.shop, subscriber.email, locale)}
          />,
        ),
      })),
    );
    const { data, error } = await resend.batch.send(emails, {
      batchValidation: "permissive",
      idempotencyKey: `${session.shop}:${runId}:${afterId}`,
    });
    if (error || !data) {
      await releaseMails(session.shop, reserved);
      failed = batch.length;
      message = errorText(error) || t("notifySendFailed");
      console.error("Resend batch send failed", error);
    } else {
      const errors = Array.isArray(data.errors) ? data.errors : [];
      const failedIndexes = new Set<number>();
      for (const item of errors) {
        if (item && typeof item.index === "number") failedIndexes.add(item.index);
      }
      const accepted =
        errors.length > 0 && failedIndexes.size === 0
          ? []
          : batch.filter((_, index) => !failedIndexes.has(index));
      sent = accepted.length;
      failed = batch.length - sent;
      await releaseMails(session.shop, reserved - sent);
      try {
        await recordDeliveries(session.shop, accepted);
      } catch (recordError) {
        console.error(
          "mail delivery record failed",
          recordError instanceof Error ? recordError.name : "unknown",
        );
      }
      const parts: string[] = [];
      if (failed > 0) {
        parts.push(
          errors
            .map((item) => item.message)
            .filter((item) => item.length > 0)
            .join("; ") || t("notifySendFailed"),
        );
        console.error("Resend rejected batch emails", errors);
      }
      if (limited) parts.push(t("notifyQuotaShort"));
      message = parts.join(" ");
    }
  } catch (error) {
    await releaseMails(session.shop, reserved);
    failed = batch.length;
    message = errorText(error) || t("notifySendFailed");
    console.error("Resend batch send failed", error);
  }

  const nextAfterId = batch[batch.length - 1]!.id;
  return {
    ok: failed === 0,
    sent,
    failed,
    done: limited || subscribers.length < BATCH_SIZE,
    afterId,
    nextAfterId,
    runId,
    message,
  };
};

type PickedItem = RequestedItem & {
  title: string;
  imageUrl: string | null;
};

function itemPayload(items: PickedItem[]) {
  return JSON.stringify(
    items.map(({ productId, variantId }) => ({ productId, variantId })),
  );
}

function DragGrip() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="5" cy="4" r="1.2" fill="currentColor" />
      <circle cx="11" cy="4" r="1.2" fill="currentColor" />
      <circle cx="5" cy="8" r="1.2" fill="currentColor" />
      <circle cx="11" cy="8" r="1.2" fill="currentColor" />
      <circle cx="5" cy="12" r="1.2" fill="currentColor" />
      <circle cx="11" cy="12" r="1.2" fill="currentColor" />
    </svg>
  );
}

export default function NotifyPage() {
  const data = useLoaderData<typeof loader>();
  const { search } = useLocation();
  const navigate = useNavigate();
  const t = translate(data.locale);
  const canSend = data.canSend && data.subscriberCount > 0;
  const fetcher = useFetcher<typeof action>();
  const previewFetcher = useFetcher<typeof action>();
  const [productId, setProductId] = useState(data.products[0]?.id ?? "");
  const [variantId, setVariantId] = useState("");
  const [items, setItems] = useState<PickedItem[]>([]);
  const [query, setQuery] = useState(data.query);
  const [totals, setTotals] = useState({ sent: 0, failed: 0 });
  const [failure, setFailure] = useState("");
  const [running, setRunning] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [runId, setRunId] = useState("");
  const [dragKey, setDragKey] = useState<string | null>(null);
  const applied = useRef("");
  const pendingItems = useRef("[]");
  const dragKeyRef = useRef<string | null>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const selected = data.products.find((product) => product.id === productId);
  const variants = selected?.variants?.nodes ?? EMPTY_VARIANTS;
  const selectedVariant = variants.find((variant) => variant.id === variantId);
  const submitting = running || fetcher.state !== "idle";
  const previewing = previewFetcher.state !== "idle";
  const selection = itemPayload(items);
  const previewResult = previewFetcher.data && "preview" in previewFetcher.data
    ? previewFetcher.data
    : null;
  const currentPreview = previewResult?.selection === selection && previewResult.locale === data.locale
    ? previewResult
    : null;
  const sendResult = fetcher.data && "runId" in fetcher.data ? fetcher.data : null;
  const alreadyAdded = items.some(
    (item) => item.productId === productId && item.variantId === variantId,
  );
  const atLimit = items.length >= MAX_PRODUCTS;

  useEffect(() => {
    if (!data.products.some((product) => product.id === productId)) {
      setProductId(data.products[0]?.id ?? "");
      setVariantId("");
    }
  }, [data.products, productId]);

  useEffect(() => {
    if (variantId && !variants.some((variant) => variant.id === variantId)) {
      setVariantId("");
    }
  }, [variantId, variants]);

  useEffect(() => {
    if (fetcher.state !== "idle" || !sendResult || !running) return;
    const batch = sendResult;
    if (batch.runId !== runId) return;
    const key = `${batch.afterId}:${batch.nextAfterId}:${batch.sent}:${batch.failed}:${batch.done}`;
    if (applied.current === key) return;
    applied.current = key;
    setTotals((current) => ({
      sent: current.sent + batch.sent,
      failed: current.failed + batch.failed,
    }));
    if (batch.message && (batch.sent > 0 || batch.failed > 0)) {
      setFailure(batch.message);
    }
    if (!batch.done) {
      const body = new FormData();
      body.set("items", pendingItems.current);
      body.set("afterId", String(batch.nextAfterId));
      body.set("runId", runId);
      fetcher.submit(body, { method: "post", action: `/app/notify${search}` });
      return;
    }
    setRunning(false);
  }, [fetcher, runId, running, search, sendResult]);

  function searchProducts() {
    const params = new URLSearchParams(search);
    const term = query.trim();
    if (term) params.set("q", term);
    else params.delete("q");
    navigate(`/app/notify?${params.toString()}`);
  }

  function addProduct() {
    if (!selected || atLimit || alreadyAdded || submitting) return;
    const imageUrl = selectedVariant?.image?.url || selected.featuredImage?.url || null;
    const title = selectedVariant
      ? `${selected.title} - ${selectedVariant.title}`
      : selected.title;
    setItems((current) => [
      ...current,
      { productId: selected.id, variantId, title, imageUrl },
    ]);
  }

  function removeItem(key: string) {
    setItems((current) => current.filter((item) => itemKey(item) !== key));
  }

  function onDragStart(event: DragEvent<HTMLDivElement>, key: string) {
    dragKeyRef.current = key;
    setDragKey(key);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", key);
  }

  function onDragOver(event: DragEvent<HTMLDivElement>, overKey: string) {
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const key = dragKeyRef.current;
    if (!key || key === overKey) return;
    const current = itemsRef.current;
    const from = current.findIndex((item) => itemKey(item) === key);
    const overIndex = current.findIndex((item) => itemKey(item) === overKey);
    if (from < 0 || overIndex < 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const pastMidpoint = event.clientY > rect.top + rect.height / 2;
    if (overIndex === from + 1 && !pastMidpoint) return;
    if (overIndex === from - 1 && pastMidpoint) return;
    setItems(moveItem(current, from, overIndex));
  }

  function onDragEnd() {
    dragKeyRef.current = null;
    setDragKey(null);
  }

  function requestPreview() {
    if (items.length === 0 || previewing || submitting) return;
    setPreviewOpen(true);
    const body = new FormData();
    body.set("intent", "preview");
    body.set("items", selection);
    previewFetcher.submit(body, { method: "post", action: `/app/notify${search}` });
  }

  function startSend() {
    if (!currentPreview?.preview || !canSend || previewing || submitting) return;
    const nextRun = crypto.randomUUID();
    pendingItems.current = selection;
    applied.current = "";
    setRunId(nextRun);
    setTotals({ sent: 0, failed: 0 });
    setFailure("");
    setRunning(true);
    const body = new FormData();
    body.set("items", selection);
    body.set("afterId", "0");
    body.set("runId", nextRun);
    fetcher.submit(body, { method: "post", action: `/app/notify${search}` });
  }

  const stopped = !running && fetcher.state === "idle" && sendResult;
  const status = running
    ? t("notifyProgress", totals)
    : stopped && failure
      ? `${t("notifyDone", totals)} ${failure}`
      : stopped && stopped.message
        ? stopped.message
        : stopped
          ? t("notifyDone", totals)
          : "";
  const sendStatus = status && (
    <Banner
      tone={
        running
          ? "info"
          : sendResult?.ok === false && totals.sent === 0
            ? "critical"
            : totals.failed > 0
              ? "warning"
              : "success"
      }
    >
      <p>{status}</p>
    </Banner>
  );

  return (
    <Page title={data.title} subtitle={data.subtitle}>
      <TitleBar title={data.title} />
      <BlockStack gap="400">
        {data.blockMessage && (
          <Banner tone="warning">
            <p>{data.blockMessage}</p>
          </Banner>
        )}
        {data.fromLabel && (
          <Banner tone="info">
            <p>{t("notifyFrom", { from: data.fromLabel })}</p>
          </Banner>
        )}
        <Banner tone="info">
          <p>{data.quotaLine}</p>
        </Banner>
        {data.error && (
          <Banner tone="critical">
            <p>{data.error}</p>
          </Banner>
        )}
        <Card>
          <BlockStack gap="400">
            <InlineStack gap="300" blockAlign="end">
              <div style={{ flex: 1 }}>
                <TextField
                  label={data.searchLabel}
                  value={query}
                  onChange={setQuery}
                  autoComplete="off"
                />
              </div>
              <Button onClick={searchProducts} disabled={submitting}>
                {data.searchButton}
              </Button>
            </InlineStack>
            <Select
              label={data.pickLabel}
              options={
                data.products.length === 0
                  ? [{ label: data.noneLabel, value: "" }]
                  : data.products.map((product) => ({
                      label: product.title,
                      value: product.id,
                    }))
              }
              value={productId}
              disabled={data.products.length === 0 || submitting}
              onChange={(value) => {
                setProductId(value);
                setVariantId("");
              }}
            />
            <Select
              label={data.variantLabel}
              options={[
                { label: data.noVariantLabel, value: "" },
                ...variants.map((variant) => ({
                  label: variant.title,
                  value: variant.id,
                })),
              ]}
              value={variantId}
              disabled={!selected || variants.length === 0 || submitting}
              onChange={setVariantId}
            />
            <InlineStack gap="300" blockAlign="center">
              <Button
                onClick={addProduct}
                disabled={!selected || submitting || atLimit || alreadyAdded}
              >
                {t("notifyAdd")}
              </Button>
              {atLimit ? (
                <Text as="p" variant="bodySm" tone="subdued">
                  {t("notifyTooMany", { count: MAX_PRODUCTS })}
                </Text>
              ) : alreadyAdded ? (
                <Text as="p" variant="bodySm" tone="subdued">
                  {t("notifyAlreadyAdded")}
                </Text>
              ) : null}
            </InlineStack>
            <BlockStack gap="200">
              <Text as="h2" variant="headingMd">
                {t("notifyAdded")}
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                {items.length === 0
                  ? t("notifyAddedEmpty", { count: MAX_PRODUCTS })
                  : t("notifyPreview")}
              </Text>
              <div role="list" aria-label={t("notifyAdded")}>
                <BlockStack gap="200">
                  {items.map((item, index) => {
                    const key = itemKey(item);
                    return (
                      <div
                        role="listitem"
                        key={key}
                        draggable={!submitting}
                        aria-label={t("notifyDrag")}
                        onDragStart={(event) => {
                          const target = event.target instanceof Element ? event.target : null;
                          if (target?.closest("button")) {
                            event.preventDefault();
                            return;
                          }
                          onDragStart(event, key);
                        }}
                        onDragOver={(event) => onDragOver(event, key)}
                        onDrop={(event) => event.preventDefault()}
                        onDragEnd={onDragEnd}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 12,
                          padding: "8px 12px",
                          border: "1px solid #e3e3e3",
                          borderRadius: 8,
                          background: dragKey === key ? "#f6f6f7" : "#ffffff",
                          cursor: submitting ? "default" : "grab",
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            color: "#616161",
                          }}
                        >
                          <DragGrip />
                        </div>
                        <Text as="span" variant="bodySm" tone="subdued">
                          {index + 1}
                        </Text>
                        {item.imageUrl ? (
                          <Thumbnail source={item.imageUrl} alt="" size="small" />
                        ) : null}
                        <div style={{ flex: 1 }}>
                          <Text as="span" variant="bodyMd">
                            {item.title}
                          </Text>
                        </div>
                        <Button
                          variant="plain"
                          tone="critical"
                          disabled={submitting}
                          onClick={() => removeItem(key)}
                        >
                          {t("notifyRemove")}
                        </Button>
                      </div>
                    );
                  })}
                </BlockStack>
              </div>
            </BlockStack>
            <Modal
              open={previewOpen}
              onClose={() => setPreviewOpen(false)}
              title={t("templatePreviewTitle")}
              size="large"
              loading={previewing}
              sectioned
              activator={
                <Button
                  variant="primary"
                  fullWidth
                  loading={previewing}
                  disabled={items.length === 0 || submitting || previewing}
                  onClick={requestPreview}
                >
                  {t("notifyPreviewButton")}
                </Button>
              }
              primaryAction={
                currentPreview?.preview && !previewing
                  ? {
                      content: data.sendLabel,
                      loading: submitting,
                      disabled: !canSend || submitting,
                      onAction: startSend,
                    }
                  : undefined
              }
            >
              {currentPreview?.preview ? (
                <BlockStack gap="300">
                  {sendStatus}
                  {data.subscriberCount === 0 && (
                    <Text as="p" tone="subdued">{t("notifyNoSubscribers")}</Text>
                  )}
                  <EmailPreview
                    locale={data.locale}
                    preview={currentPreview.preview}
                    description={t("notifyPreviewHelp")}
                    height="min(720px, 52vh)"
                  />
                </BlockStack>
              ) : (
                <Banner tone="critical">
                  <p>{currentPreview?.message || t("notifyPreviewFailed")}</p>
                </Banner>
              )}
            </Modal>
            <Text as="p" variant="bodySm" tone="subdued">
              {data.hint}
            </Text>
          </BlockStack>
        </Card>
        {!previewOpen && sendStatus}
      </BlockStack>
    </Page>
  );
}
