import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { runMigrations } from "../src/migrations/migrate.js";
import {
  SqlitePackageRepository,
  SqliteClientRepository,
  SqliteAdAccountRepository,
  SqliteCampaignRepository,
} from "../src/repositories/index.js";

function createTestDb() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

test("findByAdAccountAndLabel finds an existing campaign and returns null for an unknown label", async () => {
  const db = createTestDb();

  const packages = new SqlitePackageRepository(db);
  const clients = new SqliteClientRepository(db);
  const adAccounts = new SqliteAdAccountRepository(db);
  const campaigns = new SqliteCampaignRepository(db);

  const pkg = await packages.create({
    name: "Gold",
    description: "Gold plan",
    code: "gold",
    collectionFrequency: 12,
    maxAdAccounts: null,
    maxCampaigns: null,
    retentionDays: null,
    defaultVisibleKpis: [],
    features: { charts: false, dataExport: false, advancedReporting: false },
    pricingDefaults: {},
    metricThresholds: {},
  });

  const client = await clients.create({
    name: "Test Client",
    businessType: "E-commerce",
    contactEmail: "client@example.com",
    packageId: pkg.id,
    isActive: true,
  });

  const adAccount = await adAccounts.create({
    clientId: client.id,
    name: "Main Ad Account",
    status: "connected",
    source: "playwright",
    metaAdAccountId: null,
  });

  const campaignOne = await campaigns.create({
    adAccountId: adAccount.id,
    name: "Campaign One",
    objective: "unknown",
    status: "unknown",
    scrapedLabel: "Campaign One",
    metaCampaignId: null,
  });

  const found = await campaigns.findByAdAccountAndLabel(adAccount.id, "Campaign One");
  assert.equal(found?.id, campaignOne.id);

  const notFound = await campaigns.findByAdAccountAndLabel(adAccount.id, "Campaign Two");
  assert.equal(notFound, null);

  db.close();
});

test("findByAdAccountAndMetaCampaignId matches the stable Meta id and survives a rename", async () => {
  const db = createTestDb();

  const packages = new SqlitePackageRepository(db);
  const clients = new SqliteClientRepository(db);
  const adAccounts = new SqliteAdAccountRepository(db);
  const campaigns = new SqliteCampaignRepository(db);

  const pkg = await packages.create({
    name: "Gold",
    description: "Gold plan",
    code: "gold",
    collectionFrequency: 12,
    maxAdAccounts: null,
    maxCampaigns: null,
    retentionDays: null,
    defaultVisibleKpis: [],
    features: { charts: false, dataExport: false, advancedReporting: false },
    pricingDefaults: {},
    metricThresholds: {},
  });
  const client = await clients.create({
    name: "Test Client",
    businessType: "E-commerce",
    contactEmail: "client@example.com",
    packageId: pkg.id,
    isActive: true,
  });
  const adAccount = await adAccounts.create({
    clientId: client.id,
    name: "Main Ad Account",
    status: "connected",
    source: "playwright",
    metaAdAccountId: null,
  });

  const META_ID = "1200123456789012";
  const campaign = await campaigns.create({
    adAccountId: adAccount.id,
    name: "Spring Sale",
    objective: "unknown",
    status: "unknown",
    scrapedLabel: "Spring Sale",
    metaCampaignId: META_ID,
  });

  // The id is found regardless of the name it currently has.
  assert.equal(
    (await campaigns.findByAdAccountAndMetaCampaignId(adAccount.id, META_ID))?.id,
    campaign.id
  );

  // Rename in Ads Manager: the row keeps its identity.
  await campaigns.update(campaign.id, { name: "Autumn Sale" });
  const afterRename = await campaigns.findByAdAccountAndMetaCampaignId(
    adAccount.id,
    META_ID
  );
  assert.equal(
    afterRename?.id,
    campaign.id,
    "a rename must resolve to the same campaign, not fork a second row"
  );

  // An unknown id is not found, and does not match the null-id legacy row.
  assert.equal(
    await campaigns.findByAdAccountAndMetaCampaignId(adAccount.id, "9999999999999999"),
    null
  );

  db.close();
});

test("findByAdAccountAndMetaCampaignId refuses to treat a blank id as a match", async () => {
  const db = createTestDb();

  const packages = new SqlitePackageRepository(db);
  const clients = new SqliteClientRepository(db);
  const adAccounts = new SqliteAdAccountRepository(db);
  const campaigns = new SqliteCampaignRepository(db);

  const pkg = await packages.create({
    name: "Gold",
    description: "Gold plan",
    code: "gold",
    collectionFrequency: 12,
    maxAdAccounts: null,
    maxCampaigns: null,
    retentionDays: null,
    defaultVisibleKpis: [],
    features: { charts: false, dataExport: false, advancedReporting: false },
    pricingDefaults: {},
    metricThresholds: {},
  });
  const client = await clients.create({
    name: "Test Client",
    businessType: "E-commerce",
    contactEmail: "client@example.com",
    packageId: pkg.id,
    isActive: true,
  });
  const adAccount = await adAccounts.create({
    clientId: client.id,
    name: "Main Ad Account",
    status: "connected",
    source: "playwright",
    metaAdAccountId: null,
  });
  const legacy = await campaigns.create({
    adAccountId: adAccount.id,
    name: "Legacy",
    objective: "unknown",
    status: "unknown",
    scrapedLabel: "Legacy",
    metaCampaignId: null,
  });

  // A blank/whitespace id MUST NOT match the legacy row whose id is NULL. This
  // is the false-identity match that would merge every id-less campaign into one.
  for (const blank of ["", "   ", "\t\n"]) {
    assert.equal(
      await campaigns.findByAdAccountAndMetaCampaignId(adAccount.id, blank),
      null,
      `blank id ${JSON.stringify(blank)} must not resolve to ${legacy.id}`
    );
  }

  db.close();
});

test("findByAdAccountAndMetaCampaignId is scoped to one ad account", async () => {
  const db = createTestDb();

  const packages = new SqlitePackageRepository(db);
  const clients = new SqliteClientRepository(db);
  const adAccounts = new SqliteAdAccountRepository(db);
  const campaigns = new SqliteCampaignRepository(db);

  const pkg = await packages.create({
    name: "Gold",
    description: "Gold plan",
    code: "gold",
    collectionFrequency: 12,
    maxAdAccounts: null,
    maxCampaigns: null,
    retentionDays: null,
    defaultVisibleKpis: [],
    features: { charts: false, dataExport: false, advancedReporting: false },
    pricingDefaults: {},
    metricThresholds: {},
  });
  const client = await clients.create({
    name: "Test Client",
    businessType: "E-commerce",
    contactEmail: "client@example.com",
    packageId: pkg.id,
    isActive: true,
  });
  const accountA = await adAccounts.create({
    clientId: client.id,
    name: "Account A",
    status: "connected",
    source: "playwright",
    metaAdAccountId: null,
  });
  const accountB = await adAccounts.create({
    clientId: client.id,
    name: "Account B",
    status: "connected",
    source: "playwright",
    metaAdAccountId: null,
  });

  const SHARED_META_ID = "5550001112223334";
  const inA = await campaigns.create({
    adAccountId: accountA.id,
    name: "Same Meta Id In A",
    objective: "unknown",
    status: "unknown",
    scrapedLabel: "Same Meta Id In A",
    metaCampaignId: SHARED_META_ID,
  });
  await campaigns.create({
    adAccountId: accountB.id,
    name: "Same Meta Id In B",
    objective: "unknown",
    status: "unknown",
    scrapedLabel: "Same Meta Id In B",
    metaCampaignId: SHARED_META_ID,
  });

  assert.equal(
    (await campaigns.findByAdAccountAndMetaCampaignId(accountA.id, SHARED_META_ID))?.id,
    inA.id,
    "each ad account resolves its own row even for the same Meta campaign id"
  );

  db.close();
});
