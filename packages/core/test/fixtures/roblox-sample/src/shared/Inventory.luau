--!strict
-- Inventory ModuleScript (shared). Lives under ReplicatedStorage.Shared per the Rojo tree, so its
-- runtime boundary is `shared`. Returns a table of functions = its public API.

local Inventory = {}

local backpacks: { [number]: { [string]: number } } = {}

function Inventory.create(playerId: number)
	backpacks[playerId] = {}
end

function Inventory.addItem(playerId: number, itemId: string, count: number)
	local bag = backpacks[playerId]
	if not bag then
		return
	end
	bag[itemId] = (bag[itemId] or 0) + count
end

function Inventory.getCount(playerId: number, itemId: string): number
	local bag = backpacks[playerId]
	if not bag then
		return 0
	end
	return bag[itemId] or 0
end

return Inventory
