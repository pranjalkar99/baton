# Baton

Hand over what someone knows, not just what they own. Forge app (Jira global page).

    node --test tests/*.test.js   # logic tests, no Forge needed
    forge lint && forge deploy --approve MAJOR_VERSION_RULE
    forge install --upgrade --demo-site                    # answer y to new scopes

Note: dev builds reuse the registered app id of the TWG probe. Register a fresh app (and rename) before the Marketplace listing.

Demo data: "Load demo scenario" on the start page creates 6 issues (plus one unassigned vendor ticket) for the chosen
person in a project you pick, all labelled `baton-demo`. Find or bulk-delete them with the JQL `labels = baton-demo`.

Write actions (all as the signed-in user, using the existing `write:jira-work` scope, so no new consent is needed):
interview answers on Jira items are posted as a comment headed "Baton handover note"; "Hand to ..." sets the assignee
and adds the leaver as a watcher.
