export default class LabManager {
	/**
	 * Checks if labs should make more of a product.
	 */
	public needsProduct(product: string, resources: Partial<Record<ResourceConstant, number>>): boolean {
		// Don't produce too many T1 boosts. Anything else is unlimited.
		return product.length !== 2 || (resources[product] || 0) <= 10_000;
	}

	public getReactionFor(room: Room): [ResourceConstant, ResourceConstant] | null {
		const roomData = room.getResourceState();
		if (!roomData) return null;

		// Try to find possible reactions where we have a good amount of resources.
		let bestReaction = null;
		let mostResources = null;
		_.each(roomData.totalResources, (amount, resourceType) => {
			if (amount <= 0 || !REACTIONS[resourceType]) return;

			_.each(REACTIONS[resourceType], (targetType, resourceType2) => {
				const amount2 = roomData.totalResources[resourceType2] || 0;
				const resultAmount = roomData.totalResources[targetType] || 0;

				if (!this.needsProduct(targetType, roomData.totalResources)) return;
				if (amount2 <= 0) return;

				// Also prioritize reactions whose product we don't have much of.
				const maxProduction = Math.min(amount, amount2) - resultAmount;

				if (!mostResources || mostResources < maxProduction) {
					mostResources = maxProduction;
					bestReaction = [resourceType, resourceType2];
				}
			});
		});

		return bestReaction;
	}
}
