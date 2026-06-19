--!strict
-- Main server Script. Lives under ServerScriptService.Server per the Rojo tree → environment=server,
-- instance class Script. Requires the shared Inventory module (a `requires` dependency edge) and
-- wires a RemoteEvent so clients can ask the server to add an item.

local ReplicatedStorage = game:GetService("ReplicatedStorage")
local DataStoreService = game:GetService("DataStoreService")

local Inventory = require(ReplicatedStorage.Shared.Inventory)

local addItemRemote = Instance.new("RemoteEvent")
addItemRemote.Name = "AddItem"
addItemRemote.Parent = ReplicatedStorage

local saveStore = DataStoreService:GetDataStore("PlayerInventory")

addItemRemote.OnServerEvent:Connect(function(player: Player, itemId: string, count: number)
	Inventory.create(player.UserId)
	Inventory.addItem(player.UserId, itemId, count)
	local total = Inventory.getCount(player.UserId, itemId)
	saveStore:SetAsync(tostring(player.UserId), total)
end)
