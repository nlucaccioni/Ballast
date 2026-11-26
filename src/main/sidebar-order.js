// Pure sidebar-order helpers — no Electron or store access, so they can be
// unit tested directly (see test/sidebar-order.test.js). An order is the
// array config-store keeps as sidebarOrder: { type: 'app' | 'group', id }[].

// Dragging sourceAppId onto standalone targetAppId: the new group takes
// targetAppId's own slot, and sourceAppId's old slot goes away. Located
// after sourceAppId is filtered out, so a source sitting above the target
// can't shift where the group lands.
function placeNewGroup(order, sourceAppId, targetAppId, groupId) {
  const next = order.filter((item) => !(item.type === 'app' && item.id === sourceAppId));
  const targetIndex = next.findIndex((item) => item.type === 'app' && item.id === targetAppId);
  const groupEntry = { type: 'group', id: groupId };
  if (targetIndex === -1) next.push(groupEntry);
  else next.splice(targetIndex, 1, groupEntry);
  return next;
}

module.exports = { placeNewGroup };
