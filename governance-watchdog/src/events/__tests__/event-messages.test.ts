import { describe, expect, it } from "vitest";
import { EVENT_CONFIGS } from "../configs.js";
import { EventType, type QuicknodeEvent } from "../types.js";
import { createEventTitle } from "../utils/create-event-title.js";
import proposalCanceled from "../fixtures/proposal-canceled.fixture.json";
import proposalCreated from "../fixtures/proposal-created.fixture.json";
import proposalExecuted from "../fixtures/proposal-executed.fixture.json";
import proposalQueued from "../fixtures/proposal-queued.fixture.json";

const CASES = [
  [EventType.ProposalCreated, proposalCreated],
  [EventType.ProposalQueued, proposalQueued],
  [EventType.ProposalExecuted, proposalExecuted],
  [EventType.ProposalCanceled, proposalCanceled],
] as const;

describe.each(CASES)("%s message rendering", (eventType, fixture) => {
  // Fixtures keep bigint-like QuickNode fields as JSON strings, matching
  // production webhook payloads. Builders normalize them at render time.
  const event = fixture.result[0] as unknown as QuicknodeEvent;
  const config = EVENT_CONFIGS[eventType];

  it("validates the committed fixture", () => {
    expect(config.validateEvent(event)).toBe(true);
  });

  it("builds the Discord message", () => {
    const { content, embed } = config.getDiscordMessage(event as never);

    expect({ content, embed: embed.toJSON() }).toMatchSnapshot();
  });

  it("builds the Telegram HTML", () => {
    const title = createEventTitle(config.emoji, config.eventType);

    expect(
      config.getTelegramMessage(event as never).toHTML(title),
    ).toMatchSnapshot();
  });
});

describe("ProposalCreated titles chosen by the proposer", () => {
  const config = EVENT_CONFIGS[EventType.ProposalCreated];
  const render = (title: string) => {
    const event = {
      ...proposalCreated.result[0],
      description: JSON.stringify({ title }),
    } as never;
    return {
      // The builder throws on a title Discord would reject.
      discord: config.getDiscordMessage(event).embed.toJSON().title ?? "",
      telegram: config.getTelegramMessage(event).toHTML("Proposal Created"),
    };
  };

  it("keeps a title of 256 characters", () => {
    expect(render("x".repeat(256)).discord).toBe("x".repeat(256));
  });

  it.each([257, 5_000])("shortens a title of %i characters", (length) => {
    const { discord, telegram } = render("&".repeat(length));
    expect(discord).toBe(`${"&".repeat(255)}…`);
    expect(telegram.length).toBeLessThanOrEqual(4_096);
  });

  it("does not cut an emoji in half", () => {
    const { discord } = render("x".repeat(254) + "🙂🙂");
    expect(discord).toBe(`${"x".repeat(254)}…`);
  });

  it.each(["Upgrade \ud83d now", `\udc00${"x".repeat(300)}`])(
    "sends valid Unicode for the broken title %j",
    (title) => {
      const { discord, telegram } = render(title);
      expect(discord.isWellFormed()).toBe(true);
      expect(telegram.isWellFormed()).toBe(true);
      expect(discord).toContain("\ufffd");
    },
  );

  it.each(["", "   "])("uses the default for the empty title %j", (title) => {
    const { discord, telegram } = render(title);
    expect(discord).toBe("Proposal Created");
    expect(telegram).toContain("Untitled Proposal");
  });
});
