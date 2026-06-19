extends Node

## Autoload singleton holding run-wide state. Referenced from project.godot [autoload].

var score := 0

func add_score(points: int) -> void:
	score += points

func reset() -> void:
	score = 0
