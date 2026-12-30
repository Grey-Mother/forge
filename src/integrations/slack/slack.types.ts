// NOTE: Slack answers 200 to a call it refused, with ok false and why in error
export interface SlackAnswer {
  ok: boolean;
  error?: string;
}

export interface SlackPosted extends SlackAnswer {
  // NOTE: the channel's ID, whatever the call named it by
  channel?: string;
  ts?: string;
}

export interface SlackPermalink extends SlackAnswer {
  permalink?: string;
}

// NOTE: verbatim, so Slack makes no link or mention of its own out of the text
export interface SlackBlock {
  type: 'section';
  text: { type: 'mrkdwn'; text: string; verbatim: true };
}

// NOTE: a message forge posted: channel_id and ts are what Slack takes to update it or to reply in its thread; none when its ok came without them
export interface SlackMessage {
  channel: string;
  channel_id?: string;
  ts?: string;
  permalink?: string;
}
