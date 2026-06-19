using UnityEngine;
using UnityEngine.InputSystem;

namespace PhoenixFeather.Game
{
    /// <summary>
    /// First-person movement controller. Reads the InputSystem move vector and
    /// drives the CharacterController; exposes tuning for designers via the inspector.
    /// </summary>
    public class PlayerController : MonoBehaviour
    {
        [SerializeField] private float moveSpeed = 5f;
        [SerializeField] private float jumpHeight = 1.2f;

        public float gravity = -9.81f;
        public Camera playerCamera;

        private CharacterController _controller;
        private Vector3 _velocity;

        private void Awake()
        {
            _controller = GetComponent<CharacterController>();
        }

        public void Move(Vector2 input)
        {
            Vector3 motion = new Vector3(input.x, 0f, input.y) * moveSpeed;
            _controller.Move(motion * Time.deltaTime);
        }

        public void Jump()
        {
            _velocity.y = Mathf.Sqrt(jumpHeight * -2f * gravity);
        }
    }
}
