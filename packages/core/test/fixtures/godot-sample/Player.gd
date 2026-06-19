class_name Player
extends CharacterBody2D

## A tiny movement controller (capability: movement). Reusable-pattern candidate.

signal died

const SPEED := 220.0

func move(direction: Vector2, delta: float) -> void:
	velocity = direction.normalized() * SPEED
	move_and_slide()

func take_damage(amount: int) -> void:
	if amount > 0:
		died.emit()

func _ready() -> void:
	# private; should NOT appear in public_api.functions
	pass
