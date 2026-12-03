import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const databaseDirectory = await mkdtemp(join(tmpdir(), "film-price-validity-"));
const previous = {
  databaseUrl: process.env.DATABASE_URL,
  postgresUrl: process.env.POSTGRES_URL,
  quotationDb: process.env.POUCH_QUOTATION_DB,
};
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
process.env.POUCH_QUOTATION_DB = join(databaseDirectory, "quotations.sqlite");

const { FILM_PRICE_OPEN_EFFECTIVE_TO, listFilmPrices, resolveFilmUnitPrices, upsertFilmPrice } = await import(
  "@/lib/film-price-store",
);
const { defaultParameters } = await import("@/lib/constants");

afterAll(async () => {
  const { resetSqlClientForTest } = await import("@/lib/db");
  await resetSqlClientForTest();
  if (previous.databaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previous.databaseUrl;
  if (previous.postgresUrl === undefined) delete process.env.POSTGRES_URL;
  else process.env.POSTGRES_URL = previous.postgresUrl;
  if (previous.quotationDb === undefined) delete process.env.POUCH_QUOTATION_DB;
  else process.env.POUCH_QUOTATION_DB = previous.quotationDb;
  await rm(databaseDirectory, { recursive: true, force: true });
});

function addMonths(from: string): string {
  const date = new Date(`${from}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + 1);
  return date.toISOString().slice(0, 10);
}

describe("digital film price validity", () => {
  it("stores a price without an end date as open-ended and closes it when the same band is replaced", async () => {
    await upsertFilmPrice({
      band: "lte570",
      tier: "500",
      unitPriceYenPerM: "348.5",
      effectiveFrom: "2026-12-03",
      memo: "legacy automatic one month",
    }, "validity-test");

    const [inserted] = await listFilmPrices();
    expect(inserted.effectiveTo).toBe(FILM_PRICE_OPEN_EFFECTIVE_TO);

    await upsertFilmPrice({
      band: "lte570",
      tier: "500",
      unitPriceYenPerM: "359",
      effectiveFrom: "2027-02-01",
      memo: "replacement",
    }, "validity-test");
    const rows = await listFilmPrices();
    const oldRow = rows.find((row) => row.unitPriceYenPerM === "348.5");
    const newRow = rows.find((row) => row.unitPriceYenPerM === "359");
    expect(oldRow?.effectiveTo).toBe("2027-02-01");
    expect(newRow?.effectiveTo).toBe(FILM_PRICE_OPEN_EFFECTIVE_TO);

    const beforeReplacement = await resolveFilmUnitPrices("2027-01-31", defaultParameters.filmUnitPrices);
    const afterReplacement = await resolveFilmUnitPrices("2027-02-01", defaultParameters.filmUnitPrices);
    expect(beforeReplacement.lte570["500"]).toBe("348.5");
    expect(afterReplacement.lte570["500"]).toBe("359");
  });

  it("keeps a legacy automatic one-month row active until a newer row starts", async () => {
    await upsertFilmPrice({
      band: "571to740",
      tier: "500",
      unitPriceYenPerM: "425.5",
      effectiveFrom: "2026-12-03",
      effectiveTo: addMonths("2026-12-03"),
      memo: "production-compatible legacy row",
    }, "validity-test");

    const afterAutomaticExpiry = await resolveFilmUnitPrices("2027-01-04", defaultParameters.filmUnitPrices);
    expect(afterAutomaticExpiry["571to740"]["500"]).toBe("425.5");
  });
});
