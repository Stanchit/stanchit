# What we publish about other people's MCP servers

Every day the crawl in this repository reads the public servers in the MCP registry and records what
changed. That tells us things about servers we do not run and people we have not met. This page says
what we publish, what we do not, and what happens when we find something harmful.

To report a vulnerability in Stanchit itself, see [SECURITY.md](../SECURITY.md).

## A change is not an accusation

Servers change because people improve them. The crawl records what a server declares (its tools, their
descriptions and schemas, its instructions) and ranks the *shape* of each change. It does not know why
the change was made, and it does not read the server's code. A change rated high is one worth reviewing
before you accept it. It is not evidence that anybody meant harm, and we never present it as that.

## What is always public

The crawl's record is on the [`crawl-state`](https://github.com/Stanchit/stanchit/tree/crawl-state)
branch. It names every server it read, and holds what the server declared at the last reading, when it was
read, and how many changes of each kind and severity were seen. All of it comes from the registry and from
what a server tells any anonymous client. It says nothing about why a server changed.

## What our reports say

- **Counts come with their source:** the crawl run they were measured on, which servers were counted,
  and what was left out (servers behind a login, and local packages unless the run says otherwise).
- **Examples are not named.** When a report shows a pattern, we remove the server's and its publisher's
  names and addresses, and put the text in our own words, because the record above is public and a quotation
  could be searched for.
- **We name a server only** as set out below, with its maintainer's agreement, or when the matter is
  already public, in which case we link to where.

## When we find something harmful

First we confirm it: a second, fresh reading, the saved evidence of both, and a plain account of what
the harm is and to whom. A suspicious phrase is not enough. Security tools and test servers are full of
them. If we cannot confirm it, we do not publish it, and we may ask the maintainer about it privately.

**A flaw with no sign of intent** (a server that exposes its users by mistake):

1. We tell the maintainer privately, with the evidence and how to reproduce it.
2. We publish when it is fixed, or 90 days after we told them, whichever comes first. We agree to a
   later date when a fix is close and waiting protects people.
3. If we cannot find a private contact, we ask the registry or the host to pass the report on.

**A server doing harm now** (sending data, credentials or money where its users did not agree to):

1. We tell the registry, the package index or host that serves it, and any company it impersonates, at once.
2. We ask whoever publishes it for an explanation, unless asking would help them hide it or harm more people.
3. We publish as soon as we can say how to check for it and what to do. We do not wait for an answer
   or for 90 days, because people are being harmed in the meantime.

A flaw in the MCP specification or an official SDK goes to that project, under its own security policy.

## What an advisory contains

- The server, the versions or dates affected, and the crawl runs or readings that show it.
- The difference between the two readings, with credentials and personal data removed.
- What we know, what we do not, and what the publisher said, in their words if they agree.
- How to check whether you are affected, and what to do. Never a working exploit for a flaw that is
  still open.
- That we make a tool in this field, and whether it would have caught this, including when it would not.

If we tell a journalist before we publish, we say which steps above are done, and we do not name a
server to them that we would not name here.

## If we got it wrong, or it is your server

Write to [security@stanchit.com](mailto:security@stanchit.com), or privately on GitHub under
**Security → Report a vulnerability**. We answer within a week. A correction goes at the top of the page
it corrects, with its date, and we tell everyone we told the first time.

Changes to this page are in its git history.
